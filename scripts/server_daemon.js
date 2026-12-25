/**
 * server_daemon.js — SportAnaliz Pro 7/24 Otonom Sunucu Servisi
 * 
 * KULLANICI TALEBİ:
 * "her gece arka planda saat 00:15de kuponları otomatik eklesin 
 *  bana sormana gerek yok hergün eklesin bu makina server olsun"
 * 
 * Bu sunucu servisi:
 * 1. 7/24 kesintisiz arka planda çalışır.
 * 2. Her gece saat tam 00:15'te otomatik olarak:
 *    - Günün canlı bültenini ve reytingli seans kuponlarını hazırlar.
 *    - Nesine hesabına (14410079556) arka planda otonom giriş yapar.
 *    - Çıkan her modal/uyarıya ("Tamam", "Kabul Et") otomatik onay verir.
 *    - Kuponları "GG.AA.YYYY - 1", "GG.AA.YYYY - 2" şeklinde hesaba kaydeder.
 * 3. HTTP Kontrol Paneli (http://localhost:3333) üzerinden durum raporlar:
 *    - Canlı server durumu, bir sonraki çalışma saati, son kuponlar ve tek tıkla manuel tetikleme.
 * 4. Hata durumunda çökmeyi önleyen tam korumalı try/catch döngüsüne sahiptir.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const NesineService = require('../js/services/nesineService.js');
const CalibrationTracker = require('../js/analysis/calibrationTracker.js');
const PlayerIntelService = require('../js/services/playerIntelService.js');

const PORT = process.env.PORT || 3333;
const ROOT_DIR = path.join(__dirname, '..');
const DATA_CACHE_DIR = path.join(ROOT_DIR, 'data_cache');
const STATE_FILE = path.join(DATA_CACHE_DIR, 'server_daemon_state.json');
const LOG_FILE = path.join(DATA_CACHE_DIR, 'server_daemon.log');
const LOCK_FILE = path.join(DATA_CACHE_DIR, 'pipeline.lock');

const MORNING_HOUR = 6;
const MORNING_MINUTE = 0;
const EXTRAORDINARY_START_HOUR = 8;
const EXTRAORDINARY_END_HOUR = 22;
const EXTRAORDINARY_CHECK_INTERVAL_MS = 60 * 60 * 1000; // Saatte 1 kontrol
const EXTRAORDINARY_COOLDOWN_MS = 90 * 60 * 1000;       // İki olağanüstü üretim arası min 90 dk
const EXTRAORDINARY_MAX_RUNS_PER_DAY = 3;
const EXTRAORDINARY_DROP_THRESHOLD_PCT = 8.0;           // Açılışa göre >= %8 oran düşüşü (yoğun bahis/keskin para)

if (!fs.existsSync(DATA_CACHE_DIR)) {
    fs.mkdirSync(DATA_CACHE_DIR, { recursive: true });
}

function log(msg) {
    const ts = new Date().toLocaleString('tr-TR');
    const line = `[${ts}] ${msg}`;
    console.log(line);
    try {
        fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
    } catch (e) {}
}

function getState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        }
    } catch (e) {}
    return {
        serverStartedAt: new Date().toISOString(),
        lastRunDate: null,
        lastMorningRunDate: null,
        lastRunTime: null,
        lastRunStatus: 'Henüz çalışmadı',
        nextScheduledRun: 'Her Sabah 06:00 (+ Olağanüstü Durum)',
        extraordinaryDate: null,
        extraordinaryRunsToday: 0,
        lastExtraordinaryRunAt: 0,
        lastExtraordinaryCheck: 'Henüz kontrol edilmedi',
        triggeredExtraordinaryKeys: [],
        history: []
    };
}

function saveState(state) {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch (e) {
        console.error('State kaydetme hatası:', e.message);
    }
}

let isRunningTask = false;
let currentTaskStartedAt = 0;
let activeChildProc = null;
const SYNC_TIMEOUT_MS = 180 * 1000;      // 3 dakika sync tavanı
const ELECTRON_TIMEOUT_MS = 600 * 1000;  // 10 dakika Electron tavanı
const WATCHDOG_MAX_MS = 14 * 60 * 1000;  // 14 dakika genel kilit açma tavanı

function forceKillProc(proc, label = 'process') {
    if (!proc || proc.killed) return;
    try {
        if (process.platform === 'win32' && proc.pid) {
            execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore' });
        } else {
            proc.kill('SIGKILL');
        }
        log(`🛑 Zaman aşımı nedeniyle takılan ${label} (PID: ${proc.pid}) sonlandırıldı.`);
    } catch (e) {
        try { proc.kill('SIGKILL'); } catch (_) {}
    }
}

function isPidAlive(pid) {
    if (!pid || typeof pid !== 'number') return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

function acquirePipelineLock(reason) {
    try {
        if (fs.existsSync(LOCK_FILE)) {
            const raw = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
            const ageMs = Date.now() - (raw.startedAt || 0);
            if (ageMs < WATCHDOG_MAX_MS && isPidAlive(raw.pid)) {
                return { acquired: false, owner: raw };
            }
            log(`🧹 Eski/ölü pipeline.lock temizleniyor (PID: ${raw.pid}, yaş: ${Math.round(ageMs / 1000)}s)`);
            fs.unlinkSync(LOCK_FILE);
        }
        fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, startedAt: Date.now(), reason }, null, 2), 'utf8');
        return { acquired: true };
    } catch (e) {
        return { acquired: true };
    }
}

function releasePipelineLock() {
    try {
        if (fs.existsSync(LOCK_FILE)) {
            const raw = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
            if (raw.pid === process.pid) {
                fs.unlinkSync(LOCK_FILE);
            }
        }
    } catch (e) {}
}

function runSpawnWithTimeout(cmd, args, options, timeoutMs, label) {
    return new Promise((resolve) => {
        let settled = false;
        let proc = null;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (activeChildProc === proc) activeChildProc = null;
            resolve(ok);
        };
        const timer = setTimeout(() => {
            log(`⏱️ [${label}] ${Math.round(timeoutMs / 1000)}s zaman aşımı! Zorla kapatılıyor...`);
            forceKillProc(proc, label);
            finish(false);
        }, timeoutMs);

        const pipeLines = (stream, tag) => {
            if (!stream) return;
            let buf = '';
            stream.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                const lines = buf.split(/\r?\n/);
                buf = lines.pop() || '';
                lines.forEach(line => {
                    const clean = line.trimEnd();
                    if (clean) log(`[${tag}] ${clean}`);
                });
            });
            stream.on('end', () => {
                const clean = buf.trimEnd();
                if (clean) log(`[${tag}] ${clean}`);
            });
        };

        try {
            const spawnOpts = { ...options, stdio: ['ignore', 'pipe', 'pipe'] };
            proc = spawn(cmd, args, spawnOpts);
            activeChildProc = proc;
            pipeLines(proc.stdout, label);
            pipeLines(proc.stderr, `${label}:ERR`);
            proc.on('close', (code) => finish(code === 0));
            proc.on('error', (err) => {
                log(`❌ [${label} başlatma hatası]: ${err.message}`);
                finish(false);
            });
        } catch (err) {
            log(`❌ [${label} istisna]: ${err.message}`);
            finish(false);
        }
    });
}

async function executeDailyPipeline(reason = 'Her Gece 00:15 Otonom Zamanlayıcı', pipelineOpts = {}) {
    if (isRunningTask) {
        const elapsed = Date.now() - currentTaskStartedAt;
        if (elapsed > WATCHDOG_MAX_MS) {
            log(`🚨 Watchdog: Görev ${Math.round(elapsed / 1000)}s süredir takılı kaldı, kilit sıfırlanıyor...`);
            forceKillProc(activeChildProc, 'stalled-task');
            activeChildProc = null;
            isRunningTask = false;
            releasePipelineLock();
        } else {
            return { success: false, message: 'Görev zaten yürütülüyor.' };
        }
    }

    const lockRes = acquirePipelineLock(reason);
    if (!lockRes.acquired) {
        log(`⚠️ Başka bir süreç (PID: ${lockRes.owner?.pid}) şu anda boru hattını çalıştırıyor, çakışma engellendi.`);
        return { success: false, message: 'Başka bir süreç zaten boru hattını çalıştırıyor.' };
    }

    isRunningTask = true;
    currentTaskStartedAt = Date.now();
    const startTime = Date.now();
    const now = new Date();
    const dStr = String(now.getDate()).padStart(2, '0');
    const mStr = String(now.getMonth() + 1).padStart(2, '0');
    const yStr = now.getFullYear();
    const today = `${yStr}-${mStr}-${dStr}`;

    log(`===================================================================`);
    log(`🚀 OTONOM KUPON EKLEME BORU HATTI BAŞLATILDI`);
    log(`📋 Sebep: ${reason}`);
    log(`📅 Hedef Gün: ${dStr}.${mStr}.${yStr}`);
    log(`===================================================================`);

    let syncSuccess = false;
    let addSuccess = false;

    try {
        // 1. Güncel verileri ve reytingli seans kuponlarını hazırla (çift Electron açılmasın diye SKIP_NESINE_UPLOAD=1)
        log('[1/2] Canlı bülten, SofaScore/WhoScored maç reytingleri ve uzman site yorumları işleniyor...');
        const syncScript = path.join(__dirname, 'build_and_sync_all_data.js');
        const syncEnv = { ...process.env, SKIP_NESINE_UPLOAD: '1' };
        syncSuccess = await runSpawnWithTimeout('node', [syncScript], { cwd: ROOT_DIR, env: syncEnv }, SYNC_TIMEOUT_MS, 'Sync');

        let generatedCount = 0;
        try {
            const cPath = path.join(DATA_CACHE_DIR, 'nesine_coupons_today.json');
            if (fs.existsSync(cPath)) {
                const cData = JSON.parse(fs.readFileSync(cPath, 'utf8'));
                generatedCount = Array.isArray(cData.coupons) ? cData.coupons.length : (cData.totalCoupons || 0);
            }
        } catch (e) {}

        // 2. Nesine hesabına kuponları otonom kaydet (yeni kupon yoksa Electron açma)
        if (generatedCount === 0) {
            log('ℹ️ [2/2] Yeni kupon üretilmedi (uygun maçlar zaten oynandı / 2 seçenek sınırına ulaşıldı). Nesine yükleme atlandı.');
            addSuccess = true;
        } else {
            log('[2/2] Nesine.com hesabına kuponlar arka planda otonom kaydediliyor...');
            const nesineScript = path.join(__dirname, 'nesine_login_and_add_coupons.js');
            const electronExe = path.join(ROOT_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');

            const env = { ...process.env, NESINE_BACKGROUND: '1' };
            delete env.ELECTRON_RUN_AS_NODE;

            if (fs.existsSync(electronExe)) {
                addSuccess = await runSpawnWithTimeout(electronExe, [nesineScript, '--background'], { cwd: ROOT_DIR, env }, ELECTRON_TIMEOUT_MS, 'Nesine');
            } else {
                addSuccess = await runSpawnWithTimeout('npx', ['electron', nesineScript, '--background'], { cwd: ROOT_DIR, env, shell: true }, ELECTRON_TIMEOUT_MS, 'Nesine');
            }
        }

        let savedCount = 0;
        let totalCoupons = 0;
        try {
            const cPath = path.join(DATA_CACHE_DIR, 'nesine_coupons_today.json');
            if (fs.existsSync(cPath)) {
                const cData = JSON.parse(fs.readFileSync(cPath, 'utf8'));
                totalCoupons = Array.isArray(cData.coupons) ? cData.coupons.length : (cData.totalCoupons || 0);
                savedCount = typeof cData.savedCount === 'number'
                    ? cData.savedCount
                    : (Array.isArray(cData.coupons) ? cData.coupons.filter(c => c.savedInAccount === true).length : 0);
            }
        } catch (e) {}

        // 3. Masaüstü Excel takip tablosunu güncelle (dosya Excel'de açık kilitliyse boru hattını bozmasın)
        try {
            const excelScript = path.join(__dirname, 'generate_excel_tracker.js');
            if (fs.existsSync(excelScript)) {
                const excelOk = await runSpawnWithTimeout('node', [excelScript], { cwd: ROOT_DIR }, 30000, 'Excel');
                if (!excelOk) {
                    log('⚠️ Masaüstü Excel takip dosyası güncellenemedi (dosya açık olabilir).');
                }
            }
        } catch (excelErr) {
            log(`⚠️ Excel güncelleme uyarısı: ${excelErr.message}`);
        }

        const overallSuccess = Boolean(syncSuccess && addSuccess && ((totalCoupons === 0) || (savedCount > 0 && savedCount === totalCoupons)));
        const partialSuccess = Boolean(!overallSuccess && savedCount > 0);
        const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
        const state = getState();
        state.lastRunDate = today;
        if (pipelineOpts.windowKey === 'morning') state.lastMorningRunDate = today;
        else if (pipelineOpts.windowKey === 'extraordinary') {
            state.extraordinaryDate = today;
            state.extraordinaryRunsToday = (state.extraordinaryDate === today ? (state.extraordinaryRunsToday || 0) : 0) + 1;
            state.lastExtraordinaryRunAt = Date.now();
        }
        state.lastRunTime = new Date().toLocaleTimeString('tr-TR');
        state.lastRunStatus = overallSuccess
            ? (totalCoupons === 0 ? 'BAŞARILI (Yeni kupon gerekmedi - limit doldu)' : `BAŞARILI (${savedCount}/${totalCoupons} kupon)`)
            : (partialSuccess
                ? `KISMİ (${savedCount}/${totalCoupons} kupon kaydedildi)`
                : 'BAŞARISIZ (Giriş/Kupon Hatası)');
        state.history = state.history || [];
        state.history.unshift({
            date: today,
            time: state.lastRunTime,
            reason,
            duration: `${elapsedSec}s`,
            success: overallSuccess,
            savedCount,
            totalCoupons
        });
        if (state.history.length > 30) state.history.pop();
        saveState(state);

        log(`🎉 [BORU HATTI TAMAMLANDI] Süre: ${elapsedSec}s | Durum: ${state.lastRunStatus}`);
        return { success: overallSuccess, elapsed: elapsedSec, savedCount, totalCoupons };

    } catch (err) {
        log(`❌ [HATA]: ${err.message}`);
        return { success: false, error: err.message };
    } finally {
        isRunningTask = false;
        releasePipelineLock();
    }
}

// Saat kontrolü (Her 30 saniyede bir)
function checkScheduleTick() {
    const now = new Date();
    const dStr = String(now.getDate()).padStart(2, '0');
    const mStr = String(now.getMonth() + 1).padStart(2, '0');
    const yStr = now.getFullYear();
    const today = `${yStr}-${mStr}-${dStr}`;

    const hour = now.getHours();
    const minute = now.getMinutes();

    const state = getState();

    if (isRunningTask) {
        if ((Date.now() - currentTaskStartedAt) > WATCHDOG_MAX_MS) {
            log('🚨 Watchdog: Takılı kalan boru hattı tespit edildi, sıfırlanıyor...');
            forceKillProc(activeChildProc, 'watchdog-reset');
            activeChildProc = null;
            isRunningTask = false;
        } else {
            return; // Log kirliliği olmadan mevcut görevin bitmesini bekle
        }
    }

    // Her Sabah 06:00 ana üretim penceresi (06:00 sonrası henüz bugün çalışmadıysa tamamlar)
    const morningDone = (state.lastMorningRunDate === today) || (state.lastRunDate === today);
    if (!morningDone) {
        const isMorningWindow = (hour > MORNING_HOUR) || (hour === MORNING_HOUR && minute >= MORNING_MINUTE);
        if (isMorningWindow) {
            const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
            log(`⏰ [06:00 SABAH ZAMANLAYICISI] Saat ${hhmm}. Günün garanti kuponları üretilip Nesine'ye kaydediliyor...`);
            executeDailyPipeline(`06:00 Sabah Garanti Kupon Görevi (${hhmm})`, { windowKey: 'morning' });
            return;
        }
    }
}

let isCheckingExtraordinary = false;

/**
 * Gün içi olağanüstü durumları izler (saatlik):
 * 1. Açılış oranlarına göre >= %8 düşen oranlar (yüksek bahis miktarı / keskin para girişi)
 * 2. Yeni kritik sakatlık, eksik veya kadro/rotasyon krizi haberleri
 * 3. Bültene sonradan açılan yüksek sayıda yeni maçlar
 */
async function checkExtraordinaryChanges(forceManual = false) {
    if (isCheckingExtraordinary || isRunningTask) {
        return { checked: false, reason: 'Sistem şu anda başka bir işlem yürütüyor.' };
    }

    const now = new Date();
    const dStr = String(now.getDate()).padStart(2, '0');
    const mStr = String(now.getMonth() + 1).padStart(2, '0');
    const yStr = now.getFullYear();
    const today = `${yStr}-${mStr}-${dStr}`;
    const hour = now.getHours();

    if (!forceManual && (hour < EXTRAORDINARY_START_HOUR || hour > EXTRAORDINARY_END_HOUR)) {
        return { checked: false, reason: 'İzleme saatleri (08:00-22:59) dışında.' };
    }

    const state = getState();
    const morningDone = (state.lastMorningRunDate === today) || (state.lastRunDate === today);
    if (!forceManual && !morningDone) {
        return { checked: false, reason: 'Sabah 06:00 ana çalıştırması henüz tamamlanmadı.' };
    }

    if (state.extraordinaryDate !== today) {
        state.extraordinaryDate = today;
        state.extraordinaryRunsToday = 0;
        state.triggeredExtraordinaryKeys = [];
        state.lastExtraordinaryRunAt = 0;
    }

    if (!forceManual && (state.extraordinaryRunsToday || 0) >= EXTRAORDINARY_MAX_RUNS_PER_DAY) {
        return { checked: false, reason: `Günlük olağanüstü kupon limiti (${EXTRAORDINARY_MAX_RUNS_PER_DAY}) doldu.` };
    }
    if (!forceManual && state.lastExtraordinaryRunAt && (Date.now() - state.lastExtraordinaryRunAt) < EXTRAORDINARY_COOLDOWN_MS) {
        return { checked: false, reason: 'Bekleme süresi (90 dk) henüz dolmadı.' };
    }

    isCheckingExtraordinary = true;
    try {
        const fetchFn = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');
        const resp = await fetchFn('https://cdnbulten.nesine.com/api/bulten/getprebultenfull', {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
        });
        if (!resp.ok) {
            return { checked: false, reason: `Bülten HTTP ${resp.status}` };
        }
        const rawData = await resp.json();
        const parsedMatches = NesineService.parseEvents(rawData, 'football') || [];

        const nowMs = Date.now();
        const upcoming = parsedMatches.filter(m => {
            if (CalibrationTracker.isBlacklistedLeague(m.league)) return false;
            if (!m.matchDate) return true;
            const mt = new Date(m.matchDate).getTime();
            return isNaN(mt) || mt > (nowMs + 25 * 60 * 1000);
        });

        const snapPath = path.join(DATA_CACHE_DIR, `odds_opening_snapshot_${today}.json`);
        let snapOdds = {};
        if (fs.existsSync(snapPath)) {
            try {
                const snapData = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
                snapOdds = snapData?.oddsByCode || {};
            } catch (e) {}
        }

        const triggeredSet = new Set(Array.isArray(state.triggeredExtraordinaryKeys) ? state.triggeredExtraordinaryKeys : []);
        const newTriggers = [];
        const newKeys = [];

        const WATCH_ODD_KEYS = [
            { key: 'home', label: 'MS1' },
            { key: 'draw', label: 'MSX' },
            { key: 'away', label: 'MS2' },
            { key: 'over25', label: '2.5 Üst' },
            { key: 'under25', label: '2.5 Alt' },
            { key: 'bttsYes', label: 'KG Var' },
            { key: 'bttsNo', label: 'KG Yok' },
            { key: 'cs1X', label: 'ÇŞ 1-X' },
            { key: 'csX2', label: 'ÇŞ X-2' }
        ];

        let newMatchCount = 0;
        upcoming.forEach(m => {
            const code = String(m.iddaaCode || m.code || '');
            if (!code) return;
            const openEntry = snapOdds[code];
            if (!openEntry) {
                newMatchCount++;
                return;
            }
            const curOdds = m.odds || {};
            WATCH_ODD_KEYS.forEach(({ key, label }) => {
                const openVal = parseFloat(openEntry[key]);
                const curVal = parseFloat(curOdds[key]);
                if (!isFinite(openVal) || !isFinite(curVal) || openVal <= 1.05 || curVal <= 1.01) return;
                const dropPct = ((openVal - curVal) / openVal) * 100;
                const trigKey = `drop:${code}:${key}`;
                if (dropPct >= EXTRAORDINARY_DROP_THRESHOLD_PCT && !triggeredSet.has(trigKey)) {
                    newKeys.push(trigKey);
                    newTriggers.push(`${m.homeTeam}-${m.awayTeam} (${label}: ${openVal}→${curVal}, -%${dropPct.toFixed(1)})`);
                }
            });
        });

        const newMatchesTrigKey = `new_matches:${Math.floor(newMatchCount / 5)}`;
        if (newMatchCount >= 5 && !triggeredSet.has(newMatchesTrigKey)) {
            newKeys.push(newMatchesTrigKey);
            newTriggers.push(`Bültene ${newMatchCount} yeni maç eklendi`);
        }

        // Kritik sakatlık / rotasyon / kadro krizi taraması
        try {
            await PlayerIntelService.enrichMatchesWithIntel(
                upcoming.slice(0, 35),
                DATA_CACHE_DIR,
                (m) => !CalibrationTracker.isBlacklistedLeague(m.league)
            );
            upcoming.slice(0, 35).forEach(m => {
                const code = String(m.iddaaCode || m.code || '');
                const news = m.playerIntel?.news;
                if (!code || !news) return;
                const hCrit = (news.homeNews?.injurySeverity || 0) >= 2 || news.homeNews?.crisisOrRotation;
                const aCrit = (news.awayNews?.injurySeverity || 0) >= 2 || news.awayNews?.crisisOrRotation;
                const newsKey = `news:${code}`;
                if ((hCrit || aCrit) && !triggeredSet.has(newsKey)) {
                    const who = hCrit ? m.homeTeam : m.awayTeam;
                    newKeys.push(newsKey);
                    newTriggers.push(`${who} kritik sakatlık/kadro haberi`);
                }
            });
        } catch (newsErr) {
            log(`⚠️ Olağanüstü haber tarama uyarısı: ${newsErr.message}`);
        }

        const timeLabel = now.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
        if (newTriggers.length > 0) {
            state.triggeredExtraordinaryKeys = [...triggeredSet, ...newKeys].slice(-120);
            state.lastExtraordinaryCheck = `${timeLabel} — 🚨 ${newTriggers.length} sinyal (${newTriggers[0]})`;
            saveState(state);

            const reasonMsg = `Olağanüstü Durum (${newTriggers.slice(0, 2).join(' | ')})`;
            log(`🚨 [OLAĞANÜSTÜ DURUM ALGILANDI] ${newTriggers.slice(0, 3).join(' ; ')}`);
            executeDailyPipeline(reasonMsg, { windowKey: 'extraordinary' });
            return { checked: true, triggered: true, triggers: newTriggers };
        } else {
            state.lastExtraordinaryCheck = `${timeLabel} — Normal (ekstra düşüş/sakatlık yok)`;
            saveState(state);
            log(`🔎 [OLAĞANÜSTÜ KONTROL] ${upcoming.length} maç tarandı — yeni ekstra sinyal yok.`);
            return { checked: true, triggered: false, scanned: upcoming.length };
        }
    } catch (err) {
        log(`⚠️ [OLAĞANÜSTÜ KONTROL HATASI]: ${err.message}`);
        return { checked: false, error: err.message };
    } finally {
        isCheckingExtraordinary = false;
    }
}

// Windows Task Scheduler kaydı (Her Sabah 06:00)
function ensureWindowsTask() {
    try {
        const batPath = path.join(ROOT_DIR, 'NESINE_KUPON_OTOMATIK_EKLE.bat');
        ['SportAnaliz_Nesine_0015', 'SportAnaliz_Nesine_1630'].forEach(oldName => {
            try { execSync(`schtasks /Delete /TN "${oldName}" /F`, { stdio: 'ignore' }); } catch (_) {}
        });
        const tasks = [
            { name: 'SportAnaliz_Nesine_0600', time: '06:00' }
        ];
        tasks.forEach(t => {
            const cmd = `schtasks /Create /SC DAILY /TN "${t.name}" /TR "\\"${batPath}\\"" /ST ${t.time} /F`;
            execSync(cmd, { stdio: 'ignore' });
            log(`🛡️ Windows Görev Zamanlayıcısı doğrulandı: ${t.name} (${t.time})`);
        });
    } catch (e) {
        log(`Windows Görev Zamanlayıcı bildirimi: ${e.message}`);
    }
}

// HTTP Kontrol Paneli Sunucusu
const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    
    // API: Anında Çalıştır
    if (url.pathname === '/api/run-now') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (isRunningTask) {
            return res.end(JSON.stringify({ status: 'already_running', message: 'İşlem zaten arka planda yürütülüyor.' }));
        }
        executeDailyPipeline('Web Kontrol Panelinden Manuel Tetikleme');
        return res.end(JSON.stringify({ status: 'started', message: 'Nesine kupon ekleme işlemi arka planda başlatıldı.' }));
    }

    // API: Olağanüstü Durum Kontrolü (Manuel Tetikleme)
    if (url.pathname === '/api/check-extraordinary') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        checkExtraordinaryChanges(true).then(result => {
            res.end(JSON.stringify(result));
        }).catch(err => {
            res.end(JSON.stringify({ checked: false, error: err.message }));
        });
        return;
    }

    // API: Durum Bilgisi
    if (url.pathname === '/api/status') {
        const state = getState();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({
            serverActive: true,
            isRunningTask,
            state,
            currentTime: new Date().toLocaleTimeString('tr-TR')
        }));
    }

    // Ana Sayfa Dashboard UI
    const state = getState();
    let couponData = null;
    try {
        const cPath = path.join(DATA_CACHE_DIR, 'nesine_coupons_today.json');
        if (fs.existsSync(cPath)) {
            couponData = JSON.parse(fs.readFileSync(cPath, 'utf8'));
        }
    } catch (e) {}

    const coupons = couponData?.coupons || [];
    let couponCardsHtml = '';
    coupons.forEach(c => {
        let picksHtml = '';
        (c.picks || []).forEach(p => {
            const simBadge = p.simProb != null ? `<span style="color:#38BDF8;font-size:11px;margin-left:8px;">🎲 Sim: %${p.simProb} · Adil: ${p.fairOdd || '-'} · MBS ${p.mbs || 3}</span>` : '';
            const sharpBadgeHtml = p.sharpBadge ? `<span style="color:#10B981;font-size:11px;margin-left:6px;background:rgba(16,185,129,0.12);padding:1px 6px;border-radius:4px;">${p.sharpBadge}</span>` : '';
            picksHtml += `
                <div style="background:#1E293B;padding:8px 12px;border-radius:6px;margin-bottom:6px;font-size:13px;display:flex;justify-content:space-between;align-items:center;">
                    <div>
                        <b>${p.timeStr || ''}</b> ${p.homeTeam} - ${p.awayTeam} 
                        <span style="color:#10B981;font-weight:bold;margin-left:8px;">${p.pickTitle}</span>
                        ${simBadge}${sharpBadgeHtml}
                        ${p.playerRating ? `<div style="color:#C084FC;font-size:11px;margin-top:2px;">🏃 ${p.playerRating}</div>` : ''}
                        ${p.newsSummary ? `<div style="color:#FDA4AF;font-size:11px;margin-top:2px;">📰 ${p.newsSummary}</div>` : ''}
                        ${p.siteReview ? `<div style="color:#94A3B8;font-size:11px;margin-top:2px;">✍️ ${p.siteReview}</div>` : ''}
                    </div>
                    <div style="background:#334155;color:#F59E0B;padding:3px 8px;border-radius:4px;font-weight:bold;">${p.odd}</div>
                </div>
            `;
        });

        const simSummary = c.simulation ? `<span style="background:rgba(56,189,248,0.15);border:1px solid #38BDF8;color:#38BDF8;font-size:11px;font-weight:bold;padding:3px 8px;border-radius:4px;margin-left:8px;">🎲 MC Sim: %${c.simulation.mcWinProbPct} (${c.picks?.length || 0} Maç)</span>` : '';

        couponCardsHtml += `
            <div style="background:#0F172A;border:1px solid #334155;border-radius:10px;padding:16px;margin-bottom:14px;box-shadow:0 4px 12px rgba(0,0,0,0.3);">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;border-bottom:1px solid #1E293B;padding-bottom:8px;">
                    <div>
                        <span style="background:#3B82F6;color:#fff;font-size:11px;font-weight:bold;padding:3px 8px;border-radius:4px;margin-right:8px;">${c.sessionName || 'Seans'}</span>
                        <b style="font-size:15px;color:#F8FAFC;">${c.title}</b>
                        ${simSummary}
                    </div>
                    <div style="font-size:15px;color:#10B981;font-weight:bold;">Toplam Oran: ${c.totalOdd}</div>
                </div>
                ${picksHtml}
            </div>
        `;
    });

    const html = `
    <!DOCTYPE html>
    <html lang="tr">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>SportAnaliz Pro — 7/24 Otonom Nesine Sunucusu</title>
        <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #090D16; color: #F1F5F9; margin: 0; padding: 24px; }
            .container { max-width: 1000px; margin: 0 auto; }
            .header { display: flex; justify-content: space-between; align-items: center; background: #0F172A; padding: 20px 24px; border-radius: 12px; border: 1px solid #1E293B; margin-bottom: 20px; box-shadow: 0 4px 20px rgba(0,0,0,0.4); }
            .status-badge { display: inline-flex; align-items: center; gap: 8px; background: rgba(16, 185, 129, 0.15); color: #10B981; border: 1px solid #10B981; padding: 6px 14px; border-radius: 20px; font-weight: bold; font-size: 13px; }
            .dot { width: 8px; height: 8px; background: #10B981; border-radius: 50%; box-shadow: 0 0 10px #10B981; animation: pulse 2s infinite; }
            @keyframes pulse { 0% { opacity: 1; } 50% { opacity: 0.4; } 100% { opacity: 1; } }
            .btn { background: linear-gradient(135deg, #10B981, #059669); color: #fff; border: none; padding: 10px 20px; border-radius: 8px; font-weight: bold; cursor: pointer; font-size: 14px; transition: transform 0.1s, opacity 0.2s; }
            .btn:hover { opacity: 0.9; transform: translateY(-1px); }
            .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 24px; }
            .card { background: #0F172A; border: 1px solid #1E293B; border-radius: 10px; padding: 16px; }
            .card-title { color: #94A3B8; font-size: 12px; text-transform: uppercase; font-weight: bold; margin-bottom: 6px; }
            .card-value { font-size: 20px; font-weight: bold; color: #F8FAFC; }
        </style>
    </head>
    <body>
        <div class="container">
            <div class="header">
                <div>
                    <h2 style="margin: 0 0 6px 0; color: #F8FAFC;">⚡ SportAnaliz Pro Server</h2>
                    <div style="color: #94A3B8; font-size: 13px;">Nesine.com 7/24 Arka Plan Otonom Kupon Kaydedici</div>
                </div>
                <div style="display: flex; gap: 12px; align-items: center;">
                    <a href="https://www.nesine.com/kuponlarim/iddaa-kayitli" target="_blank" style="text-decoration:none;" class="btn" style="background:#2563EB;">🔗 NESİNE'DE GÖR (KAYITLI KUPONLAR)</a>
                    <button class="btn" onclick="triggerRunNow()">⚡ ŞİMDİ YENİDEN EKLE</button>
                </div>
            </div>

            <div class="grid">
                <div class="card">
                    <div class="card-title">⏰ Zamanlanmış Saat</div>
                    <div class="card-value" style="color: #38BDF8; font-size: 16px;">Her Sabah 06:00 (+ Olağanüstü Takip)</div>
                    <div style="color: #94A3B8; font-size: 11px; margin-top: 6px;">🔎 ${state.lastExtraordinaryCheck || 'Saatlik kontrol aktif (08:00-22:59)'}</div>
                </div>
                <div class="card">
                    <div class="card-title">👤 Nesine Hesabı</div>
                    <div class="card-value">14410079556</div>
                </div>
                <div class="card">
                    <div class="card-title">📅 Son Çalışma</div>
                    <div class="card-value" style="font-size: 16px;">${state.lastRunDate || 'Henüz Yok'} (${state.lastRunTime || '--:--'})</div>
                </div>
                <div class="card">
                    <div class="card-title">📊 Son İşlem Durumu</div>
                    <div class="card-value" style="color: ${String(state.lastRunStatus || '').includes('BAŞARILI') ? '#10B981' : (String(state.lastRunStatus || '').includes('KISMİ') ? '#F59E0B' : '#EF4444')}; font-size: 16px;">${state.lastRunStatus}</div>
                </div>
            </div>

            <h3 style="color: #F8FAFC; margin-bottom: 14px;">📋 Günün Hazır Kuponları (${coupons.length} Adet)</h3>
            ${couponCardsHtml || '<div style="color:#94A3B8;">Henüz kupon verisi yüklenmedi.</div>'}

            <h3 style="color: #F8FAFC; margin: 24px 0 10px 0;">📜 Son Sunucu Kayıtları</h3>
            <pre style="background:#0F172A;border:1px solid #1E293B;border-radius:10px;padding:14px;color:#CBD5E1;font-size:12px;overflow-x:auto;white-space:pre-wrap;line-height:1.45;">${(() => {
                try {
                    if (!fs.existsSync(LOG_FILE)) return 'Log dosyası henüz oluşmadı.';
                    const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split(/\r?\n/);
                    return lines.slice(-15).join('\n').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                } catch (e) {
                    return 'Log okunamadı.';
                }
            })()}</pre>
        </div>

        <script>
            function triggerRunNow() {
                if (confirm('Nesine kupon ekleme işlemi arka planda hemen başlatılsın mı?')) {
                    fetch('/api/run-now')
                        .then(r => r.json())
                        .then(data => {
                            alert(data.message);
                            setTimeout(() => location.reload(), 2000);
                        })
                        .catch(e => alert('Hata: ' + e.message));
                }
            }
            setInterval(() => {
                fetch('/api/status').then(r => r.json()).then(data => {
                    if (data.isRunningTask) {
                        console.log('Sunucu kuponları ekliyor...');
                    }
                }).catch(()=>{});
            }, 5000);
        </script>
    </body>
    </html>
    `;

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
});

// Sunucuyu başlat
server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        log(`ℹ️ Port ${PORT} zaten kullanımda (http://localhost:${PORT}). Mevcut sunucu örneği aktif, bu süreç kapatılıyor.`);
        process.exit(0);
    } else {
        log(`❌ Sunucu hatası: ${err.message}`);
    }
});

server.listen(PORT, '0.0.0.0', () => {
    log(`===================================================================`);
    log(`🟢 SPORTANALIZ PRO SERVER BAŞLATILDI`);
    log(`📡 Web Dashboard: http://localhost:${PORT}`);
    log(`⏰ Otomatik Kupon Zamanı: Her Sabah 06:00 (+ Saatlik Olağanüstü Durum Takibi)`);
    log(`👤 Nesine Üye: 14410079556`);
    log(`===================================================================`);

    ensureWindowsTask();

    // Zamanlayıcıyı periyodik kontrol et
    setTimeout(checkScheduleTick, 3000);
    setInterval(checkScheduleTick, 30 * 1000);

    // Olağanüstü durum (oran düşüşü / bahis artışı / sakatlık haberi) saatlik takibi
    setTimeout(() => checkExtraordinaryChanges(false), 5 * 60 * 1000);
    setInterval(() => checkExtraordinaryChanges(false), EXTRAORDINARY_CHECK_INTERVAL_MS);
});

// Beklenmeyen çökmeleri engelle
process.on('uncaughtException', (err) => {
    log(`⚠️ [uncaughtException]: ${err.message}`);
});
process.on('unhandledRejection', (reason) => {
    log(`⚠️ [unhandledRejection]: ${reason}`);
});

