// ==UserScript==
// @name         API Monitor
// @namespace    http://tampermonkey.net/
// @version      3.12
// @description  Comprehensive API monitoring with integrated lib.data monitoring for web applications
// @author       AutoHero Project
// @match        *://hero-wars.com/*
// @match        *://www.hero-wars.com/*
// @match        https://apps-1701433570146040.apps.fbsbx.com/*
// @run-at       document-start
// @grant        none
// @updateURL   https://github.com/mailming/AutoHero/raw/develop/api-monitor.user.js
// @downloadURL https://github.com/mailming/AutoHero/raw/develop/api-monitor.user.js
// ==/UserScript==

(function() {
    'use strict';

    // Must run in page context (@grant none). GM_* grants put the script in a
    // Tampermonkey sandbox, so patching window.fetch/XHR never sees game traffic.

    // Configuration
    const CONFIG = {
        maxRequests: 1000,
        maxResponseSize: 1024 * 1024, // 1MB
        enableUI: true, // Enable UI for testing and debugging
        uiCollapsed: false, // false = full controls visible; use header "−" to minimize
        uiUpdateThrottleMs: 400,
        enableExport: true,
        enableFiltering: true,
        // Only log Hero Wars / Nexters API traffic (set false to capture everything)
        onlyGameApi: true,
        logLevel: 'all', // 'all', 'errors', 'requests', 'responses'
        enableFileLogging: false, // Manual export only — auto-download every few seconds is blocked by browsers
        logToFileInterval: 30000, // Only used if enableFileLogging is true
        maxLogFileSize: 10 * 1024 * 1024, // 10MB max log file size
        logFormat: 'json', // 'json', 'text', 'csv'
        // Lib.data monitoring configuration
        enableLibDataMonitoring: false, // Enable lib.data monitoring
        libDataCheckInterval: 3000, // Check lib.data every 3 seconds
        libDataLogChanges: true, // Log lib.data changes to console
        libDataSaveChanges: false // Saving every change triggers download spam
    };

    const GAME_API_HOST = 'heroes-wb.nextersglobal.com';

    function shouldCaptureUrl(url) {
        if (!url) return false;
        const s = String(url);
        if (s.startsWith('blob:') || s.startsWith('data:')) return false;

        if (!CONFIG.enableFiltering) return true;
        if (!CONFIG.onlyGameApi) {
            return /\.nextersglobal\.com\/api(?:\/|$|\?)/.test(s) ||
                (s.includes('hero-wars.com') && s.includes('/api/'));
        }

        try {
            const u = new URL(s, window.location.href);
            if (u.hostname === 'error.nextersglobal.com') return false;
            if (u.hostname.includes('-cdn.') || /^heroeswb-[a-z]-cdn\./i.test(u.hostname)) return false;
            return u.hostname === GAME_API_HOST && /^\/api(\/|$)/.test(u.pathname);
        } catch (e) {
            return s.includes(`${GAME_API_HOST}/api`);
        }
    }

    // Noise API method names stripped from batched requests/responses (telemetry, etc.)
    const IGNORED_API_CALLS = new Set(['stashClient']);

    function callNamesFromBody(body) {
        if (!body || !Array.isArray(body.calls)) return '';
        return body.calls.map(c => c && c.name).filter(Boolean).join(', ');
    }

    /** Remove ignored calls from request body; returns null if nothing left to record. */
    function filterRequestBody(body) {
        const parsed = typeof body === 'object' && body !== null ? body : safeParseBody(body);
        if (!parsed || !Array.isArray(parsed.calls)) {
            return { body: parsed, removedIdents: new Set() };
        }
        const removedIdents = new Set();
        const calls = parsed.calls.filter(c => {
            if (!c || !c.name) return !!c;
            if (IGNORED_API_CALLS.has(c.name)) {
                if (c.ident != null && c.ident !== '') removedIdents.add(String(c.ident));
                return false;
            }
            return true;
        });
        if (calls.length === 0) return { body: null, removedIdents };
        if (calls.length === parsed.calls.length) {
            return { body: parsed, removedIdents };
        }
        return { body: Object.assign({}, parsed, { calls }), removedIdents };
    }

    /** Drop response results whose ident matched a stripped request call. */
    function filterResponseBody(responseBody, removedIdents) {
        if (!responseBody || !removedIdents || removedIdents.size === 0) return responseBody;
        const parsed = typeof responseBody === 'object' && responseBody !== null
            ? responseBody
            : safeParseBody(responseBody);
        if (!parsed || !Array.isArray(parsed.results)) return responseBody;
        const results = parsed.results.filter(r => r && !removedIdents.has(String(r.ident)));
        if (results.length === parsed.results.length) return responseBody;
        return Object.assign({}, parsed, { results });
    }

    function safeParseBody(data) {
        if (data == null) return data;
        if (typeof data === 'string') {
            try { return JSON.parse(data); } catch (e) { return data; }
        }
        if (data instanceof ArrayBuffer) {
            try {
                const text = new TextDecoder().decode(data);
                try { return JSON.parse(text); } catch (e) { return text; }
            } catch (e) {
                return `[ArrayBuffer ${data.byteLength} bytes]`;
            }
        }
        return data;
    }
    
    let uiUpdateScheduled = false;
    let uiUpdateTimer = null;

    // Initialize API Monitor - Make it globally accessible
    const apiMonitor = {
        requests: [],
        responses: [],
        errors: [],
        pendingLogs: [], // New logs waiting to be written to file
        // Lib.data monitoring
        libDataMonitor: {
            isMonitoring: false,
            lastDataHash: null,
            changeCount: 0,
            intervalId: null,
            lastLibData: null
        },
        stats: {
            totalRequests: 0,
            totalResponses: 0,
            totalErrors: 0,
            startTime: Date.now(),
            logsWritten: 0,
            lastLogTime: Date.now(),
            libDataChanges: 0
        },
        
        // Add request to monitor
        addRequest: function(req) {
            if (apiMonitor.requests.length >= CONFIG.maxRequests) {
                apiMonitor.requests.shift(); // Remove oldest
            }
            
            apiMonitor.requests.push(req);
            apiMonitor.stats.totalRequests++;
            
            if (CONFIG.logLevel === 'all' || CONFIG.logLevel === 'requests') {
                const calls = req.body && req.body.calls
                    ? req.body.calls.map(c => c.name).join(', ')
                    : '';
                console.log('🔵 API_REQUEST:', req.method, req.url, calls || '');
            }
            
            // Add to pending logs for file writing
            if (CONFIG.enableFileLogging) {
                apiMonitor.pendingLogs.push({
                    type: 'request',
                    data: req,
                    timestamp: new Date().toISOString()
                });
            }
            
            apiMonitor.scheduleUIUpdate();
        },
        
        // Add response to monitor
        addResponse: function(resp) {
            if (apiMonitor.responses.length >= CONFIG.maxRequests) {
                apiMonitor.responses.shift(); // Remove oldest
            }
            
            apiMonitor.responses.push(resp);
            apiMonitor.stats.totalResponses++;
            
            if (CONFIG.logLevel === 'all' || CONFIG.logLevel === 'responses') {
                const req = apiMonitor.requests.find(r => r.id === resp.requestId);
                const names = callNamesFromBody(req && req.body);
                console.log('🟢 API_RESPONSE:', resp.status, resp.statusText, names || '', 'reqId=', resp.requestId);
            }
            
            // Add to pending logs for file writing
            if (CONFIG.enableFileLogging) {
                apiMonitor.pendingLogs.push({
                    type: 'response',
                    data: resp,
                    timestamp: new Date().toISOString()
                });
            }
            
            apiMonitor.scheduleUIUpdate();
        },
        
        // Add error to monitor
        addError: function(err) {
            if (apiMonitor.errors.length >= CONFIG.maxRequests) {
                apiMonitor.errors.shift(); // Remove oldest
            }
            
            apiMonitor.errors.push(err);
            apiMonitor.stats.totalErrors++;
            
            if (CONFIG.logLevel === 'all' || CONFIG.logLevel === 'errors') {
                console.log('🔴 API_ERROR:', JSON.stringify(err, null, 2));
            }
            
            // Add to pending logs for file writing
            if (CONFIG.enableFileLogging) {
                apiMonitor.pendingLogs.push({
                    type: 'error',
                    data: err,
                    timestamp: new Date().toISOString()
                });
            }
            
            apiMonitor.scheduleUIUpdate();
        },
        
        // Pair each captured request with its response (and error, if any)
        buildExchanges: function() {
            return apiMonitor.requests.map(req => {
                const response = apiMonitor.responses.find(r => r.requestId === req.id);
                const error = apiMonitor.errors.find(e => e.requestId === req.id);
                return {
                    id: req.id,
                    timestamp: req.timestamp,
                    type: req.type,
                    method: req.method,
                    url: req.url,
                    headers: req.headers,
                    request: req.body,
                    response: response ? response.body : null,
                    responseStatus: response ? response.status : null,
                    responseStatusText: response ? response.statusText : null,
                    responseHeaders: response ? response.headers : null,
                    responseTimestamp: response ? response.timestamp : null,
                    error: error ? error.error : null
                };
            });
        },

        // Get all data
        getAllData: function() {
            return {
                requests: apiMonitor.requests,
                responses: apiMonitor.responses,
                errors: apiMonitor.errors,
                exchanges: apiMonitor.buildExchanges(),
                stats: apiMonitor.stats,
                timestamp: new Date().toISOString(),
                url: window.location.href
            };
        },
        
        // Clear all data
        clearData: function() {
            apiMonitor.requests = [];
            apiMonitor.responses = [];
            apiMonitor.errors = [];
            apiMonitor.pendingLogs = [];
            apiMonitor.stats = {
                totalRequests: 0,
                totalResponses: 0,
                totalErrors: 0,
                startTime: Date.now(),
                logsWritten: 0,
                lastLogTime: Date.now(),
                libDataChanges: 0
            };
            apiMonitor.updateUI();
            console.log('🧹 API Monitor data cleared');
        },
        
        // Write logs to file
        writeLogsToFile: function() {
            if (!CONFIG.enableFileLogging || apiMonitor.pendingLogs.length === 0) {
                return;
            }
            
            try {
                let logContent = '';
                const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
                
                if (CONFIG.logFormat === 'json') {
                    logContent = JSON.stringify({
                        session: {
                            url: window.location.href,
                            timestamp: new Date().toISOString(),
                            logsCount: apiMonitor.pendingLogs.length
                        },
                        logs: apiMonitor.pendingLogs
                    }, null, 2);
                } else if (CONFIG.logFormat === 'text') {
                    logContent = apiMonitor.pendingLogs.map(log => {
                        return `[${log.timestamp}] ${log.type.toUpperCase()}: ${JSON.stringify(log.data, null, 2)}`;
                    }).join('\n\n');
                } else if (CONFIG.logFormat === 'csv') {
                    const headers = 'timestamp,type,url,method,status,error\n';
                    const rows = apiMonitor.pendingLogs.map(log => {
                        const data = log.data;
                        const url = data.url || '';
                        const method = data.method || '';
                        const status = data.status || '';
                        const error = data.error || '';
                        return `${log.timestamp},${log.type},"${url}","${method}","${status}","${error}"`;
                    }).join('\n');
                    logContent = headers + rows;
                }
                
                // Create filename with timestamp
                const filename = `AutoHero-API-Logs-${timestamp}.${CONFIG.logFormat === 'json' ? 'json' : CONFIG.logFormat === 'csv' ? 'csv' : 'txt'}`;
                
                // Use proper download method
                const blob = new Blob([logContent], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                
                // Update stats
                apiMonitor.stats.logsWritten += apiMonitor.pendingLogs.length;
                apiMonitor.stats.lastLogTime = Date.now();
                
                console.log(`📁 Logged ${apiMonitor.pendingLogs.length} entries to file: ${filename}`);
                
                // Clear pending logs
                apiMonitor.pendingLogs = [];
                
            } catch (error) {
                console.error('❌ Error writing logs to file:', error);
            }
        },
        
        // Force write logs to file immediately
        forceWriteLogs: function() {
            // Get all current data instead of just pending logs
            const allData = apiMonitor.getAllData();
            
            if (allData.requests.length === 0 && allData.responses.length === 0 && allData.errors.length === 0) {
                console.log('📁 No data to write');
                return;
            }
            
            try {
                let logContent = '';
                const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
                
                if (CONFIG.logFormat === 'json') {
                    logContent = JSON.stringify(allData, null, 2);
                } else if (CONFIG.logFormat === 'text') {
                    logContent = `=== API MONITOR LOGS ===\n`;
                    logContent += `Timestamp: ${allData.timestamp}\n`;
                    logContent += `URL: ${allData.url}\n`;
                    logContent += `Total Requests: ${allData.stats.totalRequests}\n`;
                    logContent += `Total Responses: ${allData.stats.totalResponses}\n`;
                    logContent += `Total Errors: ${allData.stats.totalErrors}\n\n`;
                    
                    logContent += `--- REQUESTS ---\n`;
                    allData.requests.forEach((req, i) => {
                        logContent += `${i + 1}. ${req.method} ${req.url}\n`;
                        logContent += `   Timestamp: ${req.timestamp}\n`;
                        if (req.headers && Object.keys(req.headers).length > 0) {
                            logContent += `   Headers: ${JSON.stringify(req.headers)}\n`;
                        }
                        logContent += `\n`;
                    });
                    
                    logContent += `--- RESPONSES ---\n`;
                    allData.responses.forEach((resp, i) => {
                        logContent += `${i + 1}. ${resp.status} ${resp.statusText}\n`;
                        logContent += `   Request ID: ${resp.requestId}\n`;
                        logContent += `   Timestamp: ${resp.timestamp}\n`;
                        logContent += `\n`;
                    });
                    
                    logContent += `--- ERRORS ---\n`;
                    allData.errors.forEach((err, i) => {
                        logContent += `${i + 1}. ${err.error}\n`;
                        logContent += `   Request ID: ${err.requestId}\n`;
                        logContent += `   Timestamp: ${err.timestamp}\n`;
                        logContent += `\n`;
                    });
                } else if (CONFIG.logFormat === 'csv') {
                    const headers = ['Type', 'Timestamp', 'Method', 'URL', 'Status', 'Size'];
                    const rows = [];
                    
                    allData.requests.forEach(req => {
                        rows.push(['request', req.timestamp, req.method, req.url, '', '']);
                    });
                    
                    allData.responses.forEach(resp => {
                        rows.push(['response', resp.timestamp, '', '', resp.status, JSON.stringify(resp.body).length]);
                    });
                    
                    allData.errors.forEach(err => {
                        rows.push(['error', err.timestamp, '', '', 'ERROR', err.error.length]);
                    });
                    
                    logContent = headers.join(',') + '\n' + rows.map(row => row.map(cell => `"${cell}"`).join(',')).join('\n');
                }
                
                const filename = `AutoHero-API-Logs-${timestamp}.${CONFIG.logFormat === 'json' ? 'json' : CONFIG.logFormat === 'csv' ? 'csv' : 'txt'}`;
                
                const blob = new Blob([logContent], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                
                // Update stats
                apiMonitor.stats.logsWritten += 1; // Count as one manual write
                apiMonitor.stats.lastLogTime = Date.now();
                
                console.log(`📁 Manually logged all data to file: ${filename}`);
                console.log(`📊 Logged ${allData.requests.length} requests, ${allData.responses.length} responses, ${allData.errors.length} errors`);
                
            } catch (error) {
                console.error('❌ Error writing logs to file:', error);
            }
        },
        
        // Get log statistics
        getLogStats: function() {
            return {
                totalLogsWritten: apiMonitor.stats.logsWritten,
                pendingLogs: apiMonitor.pendingLogs.length,
                lastLogTime: apiMonitor.stats.lastLogTime,
                logFormat: CONFIG.logFormat,
                fileLoggingEnabled: CONFIG.enableFileLogging
            };
        },
        
        // Export data
        exportData: function(format = 'json') {
            const data = apiMonitor.getAllData();
            
            if (format === 'json') {
                const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `api-monitor-${Date.now()}.json`;
                a.click();
                URL.revokeObjectURL(url);
            } else if (format === 'har') {
                // Convert to HAR format
                const har = this.convertToHAR(data);
                const blob = new Blob([JSON.stringify(har, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `api-monitor-${Date.now()}.har`;
                a.click();
                URL.revokeObjectURL(url);
            }
        },
        
        // Convert to HAR format
        convertToHAR: function(data) {
            const har = {
                log: {
                    version: "1.2",
                    creator: {
                        name: "API Monitor",
                        version: "2.9"
                    },
                    entries: []
                }
            };
            
            data.requests.forEach((req, index) => {
                const response = data.responses.find(r => r.requestId === req.id);
                const error = data.errors.find(e => e.requestId === req.id);
                
                const entry = {
                    startedDateTime: req.timestamp,
                    time: response ? new Date(response.timestamp) - new Date(req.timestamp) : 0,
                    request: {
                        method: req.method,
                        url: req.url,
                        httpVersion: "HTTP/1.1",
                        headers: req.headers ? Object.entries(req.headers).map(([name, value]) => ({ name, value })) : [],
                        queryString: [],
                        cookies: [],
                        headersSize: req.headers ? JSON.stringify(req.headers).length : 0,
                        bodySize: req.body ? JSON.stringify(req.body).length : 0,
                        postData: req.body ? {
                            mimeType: "application/json",
                            text: JSON.stringify(req.body)
                        } : undefined
                    },
                    response: response ? {
                        status: response.status,
                        statusText: response.statusText,
                        httpVersion: "HTTP/1.1",
                        headers: response.headers ? Object.entries(response.headers).map(([name, value]) => ({ name, value })) : [],
                        cookies: [],
                        content: {
                            size: response.body ? JSON.stringify(response.body).length : 0,
                            mimeType: response.headers && response.headers['content-type'] ? response.headers['content-type'] : 'application/json',
                            text: response.body ? (typeof response.body === 'string' ? response.body : JSON.stringify(response.body)) : ''
                        },
                        redirectURL: "",
                        headersSize: response.headers ? JSON.stringify(response.headers).length : 0,
                        bodySize: response.body ? JSON.stringify(response.body).length : 0
                    } : undefined,
                    cache: {},
                    timings: {
                        blocked: 0,
                        dns: 0,
                        connect: 0,
                        send: 0,
                        wait: 0,
                        receive: 0
                    }
                };
                
                if (error) {
                    entry.response = {
                        status: 0,
                        statusText: "Error",
                        httpVersion: "HTTP/1.1",
                        headers: [],
                        cookies: [],
                        content: {
                            size: error.error.length,
                            mimeType: "text/plain",
                            text: error.error
                        },
                        redirectURL: "",
                        headersSize: 0,
                        bodySize: error.error.length
                    };
                }
                
                har.log.entries.push(entry);
            });
            
            return har;
        },
        
        scheduleUIUpdate: function() {
            if (!CONFIG.enableUI) return;
            if (uiUpdateScheduled) return;
            uiUpdateScheduled = true;
            const delay = CONFIG.uiUpdateThrottleMs || 400;
            if (uiUpdateTimer) clearTimeout(uiUpdateTimer);
            uiUpdateTimer = setTimeout(() => {
                uiUpdateScheduled = false;
                uiUpdateTimer = null;
                apiMonitor.updateUI();
            }, delay);
        },

        setUiCollapsed: function(collapsed) {
            CONFIG.uiCollapsed = !!collapsed;
            try {
                localStorage.setItem('apiMonitorUiCollapsed', CONFIG.uiCollapsed ? '1' : '0');
            } catch (e) { /* ignore */ }
            const panel = document.getElementById('api-monitor-panel');
            const body = document.getElementById('api-monitor-panel-body');
            const quick = document.getElementById('api-monitor-quick-actions');
            const toggle = document.getElementById('api-monitor-toggle');
            if (body) body.style.display = CONFIG.uiCollapsed ? 'none' : 'block';
            if (quick) quick.style.display = CONFIG.uiCollapsed ? 'flex' : 'none';
            if (toggle) {
                toggle.textContent = CONFIG.uiCollapsed ? '▶' : '▼';
                toggle.title = CONFIG.uiCollapsed ? 'Expand API Monitor' : 'Minimize API Monitor';
            }
            if (panel) panel.style.opacity = CONFIG.uiCollapsed ? '0.92' : '1';
            apiMonitor.updateUI();
        },

        showControls: function() {
            apiMonitor.setUiCollapsed(false);
            const panel = document.getElementById('api-monitor-panel');
            if (panel) panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        },

        toggleControls: function() {
            apiMonitor.setUiCollapsed(!CONFIG.uiCollapsed);
        },

        // Update UI
        updateUI: function() {
            if (!CONFIG.enableUI) return;

            const statsLine = document.getElementById('api-monitor-stats-line');
            const toggle = document.getElementById('api-monitor-toggle');
            if (!statsLine && !toggle) return;

            const runtime = Math.round((Date.now() - apiMonitor.stats.startTime) / 1000);
            const summary = `Req ${apiMonitor.stats.totalRequests} · Resp ${apiMonitor.stats.totalResponses} · Err ${apiMonitor.stats.totalErrors} · ${runtime}s`;

            if (statsLine) statsLine.textContent = summary;
            const title = document.getElementById('api-monitor-title');
            if (title) {
                title.textContent = `API Monitor (${apiMonitor.stats.totalRequests}↔${apiMonitor.stats.totalResponses})`;
            }
        },
        
        closeDataViewer: function() {
            const el = document.getElementById('api-monitor-viewer');
            if (el) el.remove();
        },

        showData: function() {
            const data = apiMonitor.getAllData();
            if (!data.requests.length && !data.responses.length && !data.errors.length) {
                console.warn('API Monitor: nothing captured yet');
                return;
            }

            apiMonitor.closeDataViewer();

            const overlay = document.createElement('div');
            overlay.id = 'api-monitor-viewer';
            overlay.style.cssText = [
                'position:fixed', 'inset:0', 'z-index:2147483647',
                'background:rgba(0,0,0,0.82)', 'display:flex', 'flex-direction:column',
                'font-family:Arial,sans-serif', 'font-size:13px', 'color:#111'
            ].join(';');

            const card = document.createElement('div');
            card.style.cssText = [
                'margin:24px', 'flex:1', 'min-height:0', 'display:flex', 'flex-direction:column',
                'background:#fafafa', 'border-radius:8px', 'box-shadow:0 8px 32px rgba(0,0,0,0.5)',
                'overflow:hidden'
            ].join(';');

            const toolbar = document.createElement('div');
            toolbar.style.cssText = 'padding:10px 12px;background:#263238;color:#fff;display:flex;flex-wrap:wrap;gap:8px;align-items:center;';

            const rt = Math.round((Date.now() - data.stats.startTime) / 1000);
            const title = document.createElement('span');
            title.style.cssText = 'flex:1;font-weight:bold;';
            title.textContent = `Captured ${data.requests.length} API calls · ${data.responses.length} responses · ${rt}s`;
            toolbar.appendChild(title);

            const mkToolBtn = (label, onClick) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = label;
                b.style.cssText = 'padding:6px 10px;cursor:pointer;border:none;border-radius:4px;background:#455a64;color:#fff;font-size:12px;';
                b.addEventListener('click', onClick);
                return b;
            };

            toolbar.appendChild(mkToolBtn('Export JSON', () => apiMonitor.exportData('json')));
            toolbar.appendChild(mkToolBtn('Export HAR', () => apiMonitor.exportData('har')));
            toolbar.appendChild(mkToolBtn('Close', () => apiMonitor.closeDataViewer()));
            card.appendChild(toolbar);

            const scroll = document.createElement('div');
            scroll.style.cssText = 'flex:1;overflow:auto;padding:12px;';

            const pageLine = document.createElement('p');
            pageLine.style.cssText = 'margin:0 0 12px;font-size:12px;color:#555;';
            pageLine.textContent = 'Page: ' + data.url;
            scroll.appendChild(pageLine);

            const addEntry = (kind, headingText, jsonObj) => {
                const box = document.createElement('div');
                box.style.cssText = 'border:1px solid #ddd;border-radius:6px;margin:0 0 10px;padding:8px;' +
                    (kind === 'req' ? 'background:#e3f2fd' : kind === 'resp' ? 'background:#e8f5e8' : 'background:#ffebee');

                const h = document.createElement('div');
                h.style.cssText = 'font-weight:bold;margin-bottom:6px;font-size:12px;';
                h.textContent = headingText;
                box.appendChild(h);

                const pre = document.createElement('pre');
                pre.style.cssText = 'margin:0;font-size:11px;white-space:pre-wrap;word-break:break-word;max-height:320px;overflow:auto;';
                pre.textContent = JSON.stringify(jsonObj, null, 2);
                box.appendChild(pre);
                scroll.appendChild(box);
            };

            const exchanges = data.exchanges || apiMonitor.buildExchanges();
            exchanges.forEach((ex) => {
                const names = callNamesFromBody(ex.request);
                const status = ex.responseStatus != null
                    ? `${ex.responseStatus} ${ex.responseStatusText || ''}`.trim()
                    : (ex.error ? 'ERROR' : 'pending');
                const head = `${ex.method} ${ex.url} · ${status}` + (names ? ` (${names})` : '');
                addEntry('req', head, {
                    request: ex.request,
                    response: ex.response,
                    responseStatus: ex.responseStatus,
                    error: ex.error,
                    headers: ex.headers,
                    id: ex.id,
                    timestamp: ex.timestamp
                });
            });

            if (data.errors.length) {
                const pairedIds = new Set(exchanges.map(ex => ex.id));
                data.errors.forEach((err) => {
                    if (pairedIds.has(err.requestId)) return;
                    addEntry('err', 'Error (req ' + err.requestId + ')', err);
                });
            }

            card.appendChild(scroll);
            overlay.appendChild(card);
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) apiMonitor.closeDataViewer();
            });
            const root = document.body || document.documentElement;
            root.appendChild(overlay);
        },
        
        // Lib.data monitoring methods
        startLibDataMonitoring: function() {
            if (!CONFIG.enableLibDataMonitoring) {
                console.log('⚠️ Lib.data monitoring is disabled in CONFIG');
                return;
            }
            
            if (apiMonitor.libDataMonitor.isMonitoring) {
                console.log('⚠️ Lib.data monitoring already running');
                return;
            }
            
            console.log('🎮 Starting lib.data monitoring...');
            apiMonitor.libDataMonitor.isMonitoring = true;
            
            // Initial check
            apiMonitor.checkLibData();
            
            // Set up interval
            apiMonitor.libDataMonitor.intervalId = setInterval(() => {
                apiMonitor.checkLibData();
            }, CONFIG.libDataCheckInterval);
            
            console.log(`✅ Lib.data monitoring started (checking every ${CONFIG.libDataCheckInterval}ms)`);
        },
        
        stopLibDataMonitoring: function() {
            if (!apiMonitor.libDataMonitor.isMonitoring) {
                console.log('⚠️ Lib.data monitoring not running');
                return;
            }
            
            if (apiMonitor.libDataMonitor.intervalId) {
                clearInterval(apiMonitor.libDataMonitor.intervalId);
                apiMonitor.libDataMonitor.intervalId = null;
            }
            
            apiMonitor.libDataMonitor.isMonitoring = false;
            console.log('⏹️ Lib.data monitoring stopped');
        },
        
        checkLibData: function() {
            if (typeof lib === 'undefined' || !lib.data) {
                return; // lib.data not available yet
            }
            
            const currentData = lib.data;
            const currentHash = apiMonitor.getDataHash(currentData);
            
            if (currentHash !== apiMonitor.libDataMonitor.lastDataHash) {
                apiMonitor.libDataMonitor.changeCount++;
                apiMonitor.libDataMonitor.lastDataHash = currentHash;
                apiMonitor.libDataMonitor.lastLibData = JSON.parse(JSON.stringify(currentData));
                apiMonitor.stats.libDataChanges++;
                
                if (CONFIG.libDataLogChanges) {
                    console.log(`🔄 lib.data changed! (Change #${apiMonitor.libDataMonitor.changeCount})`);
                    console.log(`📊 Data keys: ${Object.keys(currentData).length} properties`);
                    console.log(`🔑 Main keys: ${Object.keys(currentData).slice(0, 10).join(', ')}`);
                }
                
                if (CONFIG.libDataSaveChanges) {
                    apiMonitor.saveLibDataToFile(currentData);
                }
                
                // Add to pending logs for API monitor
                if (CONFIG.enableFileLogging) {
                    apiMonitor.pendingLogs.push({
                        type: 'lib_data_change',
                        data: {
                            changeNumber: apiMonitor.libDataMonitor.changeCount,
                            keys: Object.keys(currentData),
                            keyCount: Object.keys(currentData).length,
                            timestamp: new Date().toISOString()
                        },
                        timestamp: new Date().toISOString()
                    });
                }
                
                apiMonitor.scheduleUIUpdate();
            }
        },
        
        getDataHash: function(data) {
            try {
                return btoa(JSON.stringify(data)).slice(0, 20);
            } catch (e) {
                return 'error_' + Date.now();
            }
        },
        
        saveLibDataToFile: function(libData) {
            try {
                const timestamp = new Date().toISOString();
                const data = {
                    timestamp: timestamp,
                    url: window.location.href,
                    libData: libData,
                    changeNumber: apiMonitor.libDataMonitor.changeCount,
                    totalChanges: apiMonitor.stats.libDataChanges,
                    source: 'api-monitor-integrated'
                };
                
                const filename = `lib-data-api-monitor-${Date.now()}.json`;
                const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                
                console.log(`📁 Saved lib.data change to: ${filename}`);
                
            } catch (error) {
                console.error('❌ Error saving lib.data to file:', error);
            }
        },
        
        getLibDataStats: function() {
            return {
                isMonitoring: apiMonitor.libDataMonitor.isMonitoring,
                changeCount: apiMonitor.libDataMonitor.changeCount,
                totalChanges: apiMonitor.stats.libDataChanges,
                lastDataHash: apiMonitor.libDataMonitor.lastDataHash,
                checkInterval: CONFIG.libDataCheckInterval,
                libDataAvailable: typeof lib !== 'undefined' && !!lib.data
            };
        },
        
        forceLibDataCheck: function() {
            console.log('🔍 Force checking lib.data...');
            apiMonitor.checkLibData();
        }
    };
    
    // Make apiMonitor globally accessible (page context — works in DevTools console)
    window.apiMonitor = apiMonitor;

    // ---- Interception (prototype hooks, same approach as HeroWarsHelper) ----
    // Replacing window.XMLHttpRequest with a wrapper constructor breaks other
    // scripts that patch XMLHttpRequest.prototype (including HWH).

    const originalFetch = window.fetch.bind(window);
    window.fetch = async function(...args) {
        const url = typeof args[0] === 'string' ? args[0] :
            (args[0] && args[0].url) ? args[0].url : String(args[0]);
        const init = args[1] || {};
        let capture = shouldCaptureUrl(url);
        const requestId = Date.now() + Math.random();

        let removedIdents = new Set();
        if (capture) {
            const rawBody = safeParseBody(init.body);
            const filtered = filterRequestBody(rawBody);
            removedIdents = filtered.removedIdents;
            if (!filtered.body) {
                capture = false;
            } else {
                apiMonitor.addRequest({
                    id: requestId,
                    type: 'fetch',
                    url: url,
                    method: init.method || (args[0] && args[0].method) || 'GET',
                    headers: init.headers || {},
                    body: filtered.body,
                    timestamp: new Date().toISOString()
                });
            }
        }

        try {
            const response = await originalFetch(...args);
            if (!capture) return response;

            const responseClone = response.clone();
            let responseBody;

            try {
                const contentType = response.headers.get('content-type') || '';

                if (contentType.includes('application/json')) {
                    responseBody = await responseClone.json();
                } else if (contentType.includes('text/')) {
                    responseBody = await responseClone.text();
                } else if (contentType.includes('image/')) {
                    responseBody = '[Binary Image Data]';
                } else if (contentType.includes('video/')) {
                    responseBody = '[Binary Video Data]';
                } else if (contentType.includes('audio/')) {
                    responseBody = '[Binary Audio Data]';
                } else {
                    try {
                        responseBody = await responseClone.text();
                    } catch (e) {
                        const arrayBuffer = await responseClone.arrayBuffer();
                        responseBody = `[Binary Data: ${arrayBuffer.byteLength} bytes]`;
                    }
                }

                if (typeof responseBody === 'string' && responseBody.length > CONFIG.maxResponseSize) {
                    responseBody = responseBody.substring(0, CONFIG.maxResponseSize) + '...[truncated]';
                }
            } catch (e) {
                responseBody = `Unable to read response body: ${e.message}`;
            }

            responseBody = filterResponseBody(responseBody, removedIdents);

            apiMonitor.addResponse({
                requestId: requestId,
                status: response.status,
                statusText: response.statusText,
                headers: Object.fromEntries(response.headers),
                body: responseBody,
                timestamp: new Date().toISOString()
            });
            return response;
        } catch (error) {
            if (capture) {
                apiMonitor.addError({
                    requestId: requestId,
                    error: error.message,
                    stack: error.stack,
                    timestamp: new Date().toISOString()
                });
            }
            throw error;
        }
    };

    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSend = XMLHttpRequest.prototype.send;
    const originalXHRSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function(method, url, ...args) {
        this._apiMonitor = {
            id: Date.now() + Math.random(),
            method: method,
            url: url,
            headers: {},
            capture: shouldCaptureUrl(url)
        };
        return originalXHROpen.apply(this, [method, url, ...args]);
    };

    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
        if (this._apiMonitor && this._apiMonitor.capture) {
            this._apiMonitor.headers[name] = value;
        }
        return originalXHRSetRequestHeader.apply(this, [name, value]);
    };

    XMLHttpRequest.prototype.send = function(data) {
        const meta = this._apiMonitor;
        if (meta && meta.capture) {
            const filtered = filterRequestBody(safeParseBody(data));
            meta.removedIdents = filtered.removedIdents;
            if (!filtered.body) {
                meta.capture = false;
                return originalXHRSend.apply(this, [data]);
            }

            apiMonitor.addRequest({
                id: meta.id,
                type: 'xhr',
                method: meta.method,
                url: meta.url,
                headers: meta.headers,
                body: filtered.body,
                timestamp: new Date().toISOString()
            });

            const removedIdents = meta.removedIdents;
            this.addEventListener('load', function() {
                let responseBody;
                try {
                    const rt = this.responseType || '';
                    if (rt === '' || rt === 'text') {
                        responseBody = this.responseText;
                        try { responseBody = JSON.parse(responseBody); } catch (e) { /* keep text */ }
                    } else if (rt === 'json') {
                        responseBody = this.response;
                    } else if (rt === 'arraybuffer') {
                        const buf = this.response;
                        try {
                            const text = new TextDecoder().decode(buf);
                            try { responseBody = JSON.parse(text); } catch (e) { responseBody = text; }
                        } catch (e) {
                            responseBody = `[ArrayBuffer ${buf && buf.byteLength} bytes]`;
                        }
                    } else if (rt === 'blob') {
                        responseBody = `[Blob ${this.response && this.response.size} bytes, type=${this.response && this.response.type}]`;
                    } else {
                        responseBody = this.response;
                    }
                } catch (e) {
                    responseBody = `Unable to read response: ${e.message}`;
                }

                if (typeof responseBody === 'string' && responseBody.length > CONFIG.maxResponseSize) {
                    responseBody = responseBody.substring(0, CONFIG.maxResponseSize) + '...[truncated]';
                }

                const headers = {};
                try {
                    const raw = this.getAllResponseHeaders();
                    if (raw) {
                        raw.split(/\r?\n/).forEach(line => {
                            const idx = line.indexOf(':');
                            if (idx > 0) {
                                headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
                            }
                        });
                    }
                } catch (e) { /* ignore */ }

                responseBody = filterResponseBody(responseBody, removedIdents);

                apiMonitor.addResponse({
                    requestId: meta.id,
                    status: this.status,
                    statusText: this.statusText,
                    body: responseBody,
                    headers: headers,
                    timestamp: new Date().toISOString()
                });
            });

            this.addEventListener('error', function() {
                apiMonitor.addError({
                    requestId: meta.id,
                    error: 'XHR Error',
                    timestamp: new Date().toISOString()
                });
            });

            this.addEventListener('timeout', function() {
                apiMonitor.addError({
                    requestId: meta.id,
                    error: 'XHR Timeout',
                    timestamp: new Date().toISOString()
                });
            });
        }

        return originalXHRSend.apply(this, [data]);
    };
    
    function makePanelButton(label, onClick, styleExtra) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.style.cssText = 'margin: 2px 0; padding: 4px 8px; width: 100%; cursor: pointer; font-size: 11px;' +
            (styleExtra || '');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onClick();
        });
        return btn;
    }

    function readUiCollapsedPreference() {
        try {
            const v = localStorage.getItem('apiMonitorUiCollapsed');
            if (v === '1') return true;
            if (v === '0') return false;
        } catch (e) { /* ignore */ }
        return CONFIG.uiCollapsed;
    }

    function makeQuickBtn(label, onClick) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.title = label;
        btn.style.cssText = 'padding: 2px 6px; font-size: 10px; cursor: pointer; border: none; border-radius: 3px; background: #444; color: #fff;';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onClick();
        });
        return btn;
    }

    // Top-right panel; controls stay available (minimize via ▼, not hidden by default)
    function addUI() {
        if (!CONFIG.enableUI) return;
        const root = document.body || document.documentElement;
        if (!root) {
            document.addEventListener('DOMContentLoaded', addUI, { once: true });
            return;
        }
        if (document.getElementById('api-monitor-panel')) return;

        CONFIG.uiCollapsed = readUiCollapsedPreference();

        const panel = document.createElement('div');
        panel.id = 'api-monitor-panel';
        panel.style.cssText = `
            position: fixed;
            top: 10px;
            right: 10px;
            z-index: 2147483646;
            font-family: Arial, sans-serif;
            font-size: 11px;
            width: 220px;
        `;

        const shell = document.createElement('div');
        shell.style.cssText = `
            background: rgba(20, 20, 24, 0.94);
            color: #eee;
            border-radius: 8px;
            border: 1px solid #4caf50;
            box-shadow: 0 2px 16px rgba(0,0,0,0.45);
            overflow: hidden;
        `;

        const header = document.createElement('div');
        header.style.cssText = 'display: flex; align-items: center; gap: 4px; padding: 6px 8px; user-select: none; border-bottom: 1px solid #333;';

        const toggle = document.createElement('button');
        toggle.id = 'api-monitor-toggle';
        toggle.type = 'button';
        toggle.style.cssText = 'background: #333; border: none; color: #eee; cursor: pointer; font-size: 10px; padding: 2px 6px; border-radius: 3px;';
        toggle.textContent = '▼';
        toggle.title = 'Minimize API Monitor';
        toggle.addEventListener('click', (e) => {
            e.stopPropagation();
            apiMonitor.toggleControls();
        });
        header.appendChild(toggle);

        const title = document.createElement('span');
        title.id = 'api-monitor-title';
        title.style.cssText = 'flex: 1; font-weight: bold; font-size: 11px;';
        title.textContent = 'API Monitor (0)';
        header.appendChild(title);
        shell.appendChild(header);

        const quick = document.createElement('div');
        quick.id = 'api-monitor-quick-actions';
        quick.style.cssText = 'display: none; flex-wrap: wrap; gap: 4px; padding: 6px 8px; border-bottom: 1px solid #333;';
        quick.appendChild(makeQuickBtn('Export', () => apiMonitor.exportData('json')));
        quick.appendChild(makeQuickBtn('View', () => apiMonitor.showData()));
        quick.appendChild(makeQuickBtn('Clear', () => apiMonitor.clearData()));
        quick.appendChild(makeQuickBtn('Show panel', () => apiMonitor.showControls()));
        shell.appendChild(quick);

        const body = document.createElement('div');
        body.id = 'api-monitor-panel-body';
        body.style.cssText = 'padding: 0 8px 8px; display: none;';

        const statsLine = document.createElement('div');
        statsLine.id = 'api-monitor-stats-line';
        statsLine.style.cssText = 'font-family: monospace; font-size: 10px; margin-bottom: 6px; color: #ccc;';
        statsLine.textContent = 'Req 0 · Resp 0 · Err 0 · 0s';
        body.appendChild(statsLine);

        body.appendChild(makePanelButton('View data', () => apiMonitor.showData()));
        body.appendChild(makePanelButton('Export JSON', () => apiMonitor.exportData('json')));
        body.appendChild(makePanelButton('Export HAR', () => apiMonitor.exportData('har')));
        body.appendChild(makePanelButton('Clear', () => apiMonitor.clearData()));
        body.appendChild(makePanelButton('Write logs', () => apiMonitor.forceWriteLogs(), 'background:#2e7d32;color:#fff;border:none;border-radius:4px;'));

        const libRow = document.createElement('div');
        libRow.style.cssText = 'display: flex; gap: 4px; margin-top: 4px;';
        const libStart = makePanelButton('Lib+', () => apiMonitor.startLibDataMonitoring(), 'flex:1;background:#1565c0;color:#fff;border:none;border-radius:4px;');
        const libStop = makePanelButton('Lib−', () => apiMonitor.stopLibDataMonitoring(), 'flex:1;background:#c62828;color:#fff;border:none;border-radius:4px;');
        libStart.style.width = 'auto';
        libStop.style.width = 'auto';
        libRow.appendChild(libStart);
        libRow.appendChild(libStop);
        body.appendChild(libRow);

        shell.appendChild(body);
        panel.appendChild(shell);
        root.appendChild(panel);

        apiMonitor.setUiCollapsed(CONFIG.uiCollapsed);
        apiMonitor.updateUI();
    }

    function ensureUiAttached() {
        if (!CONFIG.enableUI) return;
        if (!document.getElementById('api-monitor-panel')) {
            addUI();
        }
    }

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', addUI);
    } else {
        addUI();
    }
    
    // Console commands
    setInterval(ensureUiAttached, 5000);

    console.log('🚀 API Monitor v3.12 loaded (page context, document-start)');
    console.log('📊 Commands: apiMonitor.showControls() | toggleControls() | showData() | exportData("json")');
    console.log(`📁 File logging: ${CONFIG.enableFileLogging ? 'ON' : 'OFF (use Export / Write Logs)'} | onlyGameApi: ${CONFIG.onlyGameApi}`);
    
    // Auto-save data periodically (localStorage — no GM grants / sandbox)
    setInterval(() => {
        const data = apiMonitor.getAllData();
        if (data.requests.length > 0 || data.responses.length > 0) {
            try {
                localStorage.setItem('apiMonitorData', JSON.stringify({
                    stats: data.stats,
                    requestCount: data.requests.length,
                    responseCount: data.responses.length,
                    errorCount: data.errors.length,
                    timestamp: data.timestamp
                }));
            } catch (e) {
                // Quota exceeded or private mode — ignore
            }
        }
    }, 30000);
    
    // Auto-write logs to file periodically (disabled by default)
    if (CONFIG.enableFileLogging) {
        setInterval(() => {
            if (apiMonitor.pendingLogs.length > 0) {
                apiMonitor.writeLogsToFile();
            }
        }, CONFIG.logToFileInterval);
        console.log(`📁 Auto file logging every ${CONFIG.logToFileInterval}ms`);
    }
    
    // Auto-start lib.data monitoring
    if (CONFIG.enableLibDataMonitoring) {
        setTimeout(() => {
            if (typeof lib !== 'undefined' && lib.data) {
                console.log('🎯 lib.data detected, auto-starting monitoring...');
                apiMonitor.startLibDataMonitoring();
            } else {
                console.log('⏳ Waiting for lib.data to become available...');
                const checkInterval = setInterval(() => {
                    if (typeof lib !== 'undefined' && lib.data) {
                        clearInterval(checkInterval);
                        console.log('🎯 lib.data detected, auto-starting monitoring...');
                        apiMonitor.startLibDataMonitoring();
                    }
                }, 1000);
            }
        }, 2000);
    }
    
})();