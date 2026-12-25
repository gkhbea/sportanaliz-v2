const fs = require('fs');
const path = require('path');
const fetch = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');

const CACHE_DIR = path.join(__dirname, '..', 'data_cache');
// Nesine'ye kaydedilecek kuponlarda yaln\u0131zca ger\u00e7ek b\u00fclten oranlar\u0131 kullan\u0131l\u0131r
globalThis.__REQUIRE_REAL_ODDS = true;
const NesineService = require('../js/services/nesineService.js');
const CouponEngine = require('../js/analysis/couponEngine.js');
const SharpOddsService = require('../js/services/sharpOddsService.js');
const CalibrationTracker = require('../js/analysis/calibrationTracker.js');
const PlayerIntelService = require('../js/services/playerIntelService.js');
let HistoricalCouponsService = null;
try {
    HistoricalCouponsService = require('../js/services/historicalCouponsService.js');
} catch (e) {}

async function main() {
    console.log('🚀 [START] SportAnaliz Pro - Güncel Veri & Kupon Üretim Motoru Başlatıldı');

    // 1. Canlı bülteni çek veya yerel önbellekten oku
    let rawData = null;
    try {
        console.log('📡 Nesine CDN üzerinden canlı bülten kontrol ediliyor...');
        const resp = await fetch('https://cdnbulten.nesine.com/api/bulten/getprebultenfull', {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
        });
        if (resp.ok) {
            rawData = await resp.json();
            fs.writeFileSync(path.join(CACHE_DIR, 'nesine_bulten_today.json'), JSON.stringify(rawData), 'utf8');
            console.log('✅ Canlı Nesine bülteni başarıyla güncellendi.');
        }
    } catch (e) {
        console.warn('Canlı bülten indirme uyarısı:', e.message);
    }

    if (!rawData) {
        const bultenPath = path.join(CACHE_DIR, 'nesine_bulten_today.json');
        if (fs.existsSync(bultenPath)) {
            rawData = JSON.parse(fs.readFileSync(bultenPath, 'utf8'));
        }
    }

    if (!rawData) {
        console.error('Bülten verisi bulunamadı.');
        process.exit(1);
    }
    const parsedMatches = NesineService.parseEvents(rawData, 'football');
    console.log(`✅ Parsed football matches: ${parsedMatches.length}`);

    // 2. Kuponları üret
    const now = new Date();
    const dStr = String(now.getDate()).padStart(2, '0');
    const mStr = String(now.getMonth() + 1).padStart(2, '0');
    const yStr = now.getFullYear();
    const todayDot = `${dStr}.${mStr}.${yStr}`; // 18.12.2026
    const todayIso = `${yStr}-${mStr}-${dStr}`; // 2026-12-18

    // 2. Maçkolik canlı skorlarını (ve ilk yarı skorlarını) önce çek + öz-öğrenme kalibrasyonunu güncelle
    console.log('📡 [1/3] Maçkolik skorları ve kalibrasyon ağırlıkları güncelleniyor...');
    const mackolikUrl = `https://vd.mackolik.com/livedata?date=${dStr}/${mStr}/${yStr}`;
    let liveMatches = [];
    try {
        const mRes = await fetch(mackolikUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Referer': 'https://arsiv.mackolik.com/'
            },
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
        });
        if (mRes.ok) {
            const mData = await mRes.json();
            const rawM = mData.m || [];
            rawM.forEach(item => {
                const home = item[2];
                const away = item[4];
                if (!home || !away) return;
                const hScore = (item[12] !== '' && item[12] !== undefined && item[12] !== null) ? parseInt(item[12], 10) : null;
                const aScore = (item[13] !== '' && item[13] !== undefined && item[13] !== null) ? parseInt(item[13], 10) : null;
                const htRaw = String(item[7] || '');
                let htH = null, htA = null;
                if (htRaw.includes('-')) {
                    const htParts = htRaw.split('-');
                    const p0 = parseInt(htParts[0], 10);
                    const p1 = parseInt(htParts[1], 10);
                    if (!isNaN(p0) && !isNaN(p1)) { htH = p0; htA = p1; }
                }
                const stCode = item[5];
                const st = String(item[6] || item[5] || '');
                let status = 'NOT_STARTED';
                let minute = item[16] || '';
                if (stCode === 4 || stCode === 13 || st === 'MS' || st.includes('Bitti') || st.includes('MS')) {
                    status = 'FINISHED';
                    minute = 'MS';
                } else if (st === 'IY' || st.includes('İY')) {
                    status = 'LIVE';
                    minute = 'İY';
                } else if (hScore !== null && aScore !== null) {
                    status = 'LIVE';
                    if (!minute) minute = 'Canlı';
                }

                liveMatches.push({
                    id: `mackolik_${item[0]}`,
                    source: 'Mackolik',
                    homeTeam: home,
                    awayTeam: away,
                    league: item[36] ? `${item[36][1] || ''} ${item[36][3] || ''}`.trim() : 'Lig',
                    dateStr: todayDot,
                    timeStr: item[1] || '20:00',
                    homeScore: hScore !== null ? hScore : 0,
                    awayScore: aScore !== null ? aScore : 0,
                    halfTimeHome: htH,
                    halfTimeAway: htA,
                    status,
                    minute,
                    isLive: status === 'LIVE',
                    isFinished: status === 'FINISHED'
                });
            });
            console.log(`✅ Maçkolik canlı skorları alındı: ${liveMatches.length} maç`);
        }
    } catch (e) {
        console.warn('Maçkolik çekme hatası:', e.message);
    }

    const liveScoreTodayPath = path.join(CACHE_DIR, `live_scores_feed_today_${todayIso}.json`);
    const liveScoreGenericPath = path.join(CACHE_DIR, 'live_scores_feed_today.json');
    if (liveMatches.length > 0) {
        fs.writeFileSync(liveScoreTodayPath, JSON.stringify(liveMatches, null, 2), 'utf8');
        fs.writeFileSync(liveScoreGenericPath, JSON.stringify(liveMatches, null, 2), 'utf8');
    }

    // Kalibrasyon geri beslemesi ve açılış/Avrupa keskin oran sinyalleri
    const calState = CalibrationTracker.updateCalibrationFromResults(CACHE_DIR);
    console.log(`🧠 Kalibrasyon durumu: ${calState.totalEvaluated || 0} sonuçlanmış seçim değerlendirildi.`);

    SharpOddsService.trackAndCompareOpeningOdds(parsedMatches, CACHE_DIR, todayIso);
    const extSharp = await SharpOddsService.fetchExternalSharpOdds(CACHE_DIR);
    console.log(`🌍 Düşen & keskin oran sinyali hazır (${extSharp.length} uluslararası maç eşleştirilebilir).`);

    // 3. Sadece henüz başlamamış (yaklaşan) maçları filtrele ve dinamik garanti havuzundan kupon üret
    const nowMs = Date.now();
    const futureMatches = parsedMatches.filter(m => {
        if (!m.matchDate) return true;
        const mt = new Date(m.matchDate).getTime();
        return isNaN(mt) || mt > (nowMs + 5 * 60 * 1000);
    });

    // 3.1 Oyuncu Reytingi, Fiziksel Dinlenme/Yorgunluk (7g Maçkolik), ESPN Liderler ve Google News Sakatlık/Haber Tarama
    console.log('🏥 [2/3] Oyuncu reytingi, fiziksel kondisyon ve sakatlık/kadro haberleri toplanıyor...');
    await PlayerIntelService.enrichMatchesWithIntel(
        futureMatches,
        CACHE_DIR,
        (m) => !CalibrationTracker.isBlacklistedLeague(m.league)
    );
    console.log('✅ Oyuncu reytingi, kondisyon ve haber istihbaratı maç havuzuna işlendi.');

    // 3.2 Bugün Nesine'ye kaydedilmiş maçlar ve seçilen marketler (aynı maç max 2 farklı seçenek)
    const playedSelectionsByMatch = {};
    const addPlayedPick = (key, mc) => {
        if (!key || !mc) return;
        if (!Array.isArray(playedSelectionsByMatch[key])) playedSelectionsByMatch[key] = [];
        if (!playedSelectionsByMatch[key].includes(mc)) playedSelectionsByMatch[key].push(mc);
    };
    const playedFile = path.join(CACHE_DIR, `played_matches_today_${todayIso}.json`);
    if (fs.existsSync(playedFile)) {
        try {
            const pf = JSON.parse(fs.readFileSync(playedFile, 'utf8'));
            if (pf && pf.byMatch) {
                Object.entries(pf.byMatch).forEach(([k, arr]) => {
                    if (Array.isArray(arr)) arr.forEach(mc => addPlayedPick(k, String(mc)));
                });
            }
        } catch (e) {}
    }
    const existingCouponsPath = path.join(CACHE_DIR, 'nesine_coupons_today.json');
    if (fs.existsSync(existingCouponsPath)) {
        try {
            const ec = JSON.parse(fs.readFileSync(existingCouponsPath, 'utf8'));
            if (ec && ec.date === todayDot && Array.isArray(ec.coupons)) {
                ec.coupons.forEach(c => {
                    if (!c.savedInAccount || !Array.isArray(c.picks)) return;
                    c.picks.forEach(p => {
                        const mc = String(p.marketCode || '');
                        if (p.iddaaCode) addPlayedPick(String(p.iddaaCode), mc);
                        if (p.homeTeam && p.awayTeam) addPlayedPick(`${p.homeTeam}_${p.awayTeam}`, mc);
                    });
                });
            }
        } catch (e) {}
    }
    const trackedMatchCount = Object.keys(playedSelectionsByMatch).filter(k => /^\d+$/.test(k)).length;
    if (trackedMatchCount > 0) {
        console.log(`🔒 Bugün daha önce oynanan ${trackedMatchCount} maç takip ediliyor (aynı seçenek tekrarlanmaz, maç başı maks 2 farklı seçenek).`);
    }

    console.log(`📡 [3/3] Bugünün (${todayDot}) henüz başlamamış ${futureMatches.length} maçından çoklu marketli dinamik garanti kuponlar üretiliyor...`);
    const fullCoupons = CouponEngine.generateDynamicGuaranteeCoupons(futureMatches, {
        sharpService: SharpOddsService,
        calibration: CalibrationTracker,
        playerIntel: PlayerIntelService,
        playedSelectionsByMatch,
        timeSlot: 'all',
        maxCoupons: 15
    });
    console.log(`✅ ${fullCoupons.length} adet dinamik garanti kuponu üretildi (Havuz: ${fullCoupons[0]?.guaranteePoolSize || 0} garanti maç).`);

    // 4. nesine_coupons_today.json formatına dönüştür
    const formattedCoupons = fullCoupons.map((c, idx) => {
        const couponNumber = idx + 1;
        const name = `${todayDot} - ${couponNumber}`;
        const picks = (c.matches || c.picks || []).map(m => {
            const code = m.matchCode || m.iddaaCode || (m.rawData && m.rawData.eventCode) || m.code || '';
            const matchName = `${m.homeTeam} - ${m.awayTeam}`;
            const odd = m.odd ? String(m.odd) : '1.50';
            const pickTitle = m.pickTitle || m.shortPick || 'MS 1';
            const matchTime = m.matchTime || m.timeStr || '20:00';
            const matchText = `${matchTime} ${matchName} ${pickTitle} ${odd}`;
            return {
                iddaaCode: String(code),
                homeTeam: m.homeTeam,
                awayTeam: m.awayTeam,
                league: m.league,
                pickTitle,
                marketTitle: m.marketTitle || 'Maç Bahsi',
                marketCode: m.marketCode || 'MS1',
                odd,
                timeStr: matchTime,
                matchText,
                matchRating: m.matchRating || '',
                playerRating: m.playerRating || '',
                newsSummary: m.newsSummary || '',
                siteReview: m.siteReview || '',
                analysisDetail: m.analysisDetail || '',
                confidence: m.confidence || m.confidenceScore || 85,
                simProb: m.simProb ?? m.probability ?? null,
                safetyScore: m.safetyScore ?? null,
                fairOdd: m.fairOdd ?? null,
                edgePct: m.edgePct ?? m.valueEdge ?? null,
                dropPct: m.dropPct ?? null,
                sharpEdgePct: m.sharpEdgePct ?? null,
                sharpBadge: m.sharpBadge || '',
                mbs: m.mbs || 3,
                xgSim: m.xgSim || '',
                topScoresText: m.topScoresText || ''
            };
        });

        let sessionTimeRange = '18:00 - 23:59';
        if (c.timeSlot === 'morning') sessionTimeRange = '00:00 - 12:00';
        else if (c.timeSlot === 'noon') sessionTimeRange = '12:00 - 18:00';

        return {
            couponNumber,
            name,
            title: c.title,
            subtitle: c.subtitle || '',
            badge: c.badge || '🛡️ Garantör',
            totalOdd: parseFloat(c.totalOdd) || 2.50,
            winProbability: c.winProbability ?? null,
            avgProbability: c.avgProbability ?? c.avgLegProbability ?? null,
            guaranteePoolSize: c.guaranteePoolSize ?? null,
            simulation: c.simulation || null,
            picks,
            savedInAccount: false,
            screenshot: path.join(CACHE_DIR, 'screenshots', `nesine_kupon_${couponNumber}.png`),
            timestamp: new Date().toISOString(),
            timeSlot: c.timeSlot || 'evening',
            sessionName: c.sessionName || 'Akşam Kuponu',
            sessionTimeRange
        };
    });

    const nesineCouponsFile = {
        date: todayDot,
        userAccount: '14410079556',
        totalCoupons: formattedCoupons.length,
        guaranteePoolSize: formattedCoupons[0]?.guaranteePoolSize || 0,
        sessions: {
            morning: formattedCoupons.filter(c => c.timeSlot === 'morning').length,
            noon: formattedCoupons.filter(c => c.timeSlot === 'noon').length,
            evening: formattedCoupons.filter(c => c.timeSlot === 'evening').length
        },
        coupons: formattedCoupons
    };

    const nesineCouponsPath = path.join(CACHE_DIR, 'nesine_coupons_today.json');
    fs.writeFileSync(nesineCouponsPath, JSON.stringify(nesineCouponsFile, null, 2), 'utf8');
    console.log(`💾 [KAYDEDİLDİ] ${nesineCouponsPath}`);

    console.log(`💾 [KAYDEDİLDİ] Canlı skor önbellekleri:\n  - ${path.basename(liveScoreTodayPath)}\n  - ${path.basename(liveScoreGenericPath)}`);

    console.log('🎉 [BİTTİ] Tüm güncel veriler ve kuponlar başarıyla üretildi ve diske kaydedildi.');

    // Kupon üretildiğinde otomatik olarak Nesine hesabına yükle (server_daemon zaten ayrı adım olarak çalıştırıyorsa çift başlatmayı önle)
    if (formattedCoupons.length > 0 && !process.argv.includes('--no-upload') && process.env.SKIP_NESINE_UPLOAD !== '1') {
        console.log('🚀 [OTO-YÜKLEME] Üretilen kuponlar Nesine.com hesabına sıradaki numarayla (- 1, 2, 3...) otomatik yükleniyor...');
        const { spawn } = require('child_process');
        const electronExe = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
        const nesineScript = path.join(__dirname, 'nesine_login_and_add_coupons.js');
        const env = { ...process.env, NESINE_BACKGROUND: '1' };
        delete env.ELECTRON_RUN_AS_NODE;
        await new Promise((resolve) => {
            const cmd = fs.existsSync(electronExe) ? electronExe : 'npx';
            const args = fs.existsSync(electronExe) ? [nesineScript, '--background'] : ['electron', nesineScript, '--background'];
            const child = spawn(cmd, args, { cwd: path.join(__dirname, '..'), env, stdio: 'inherit', shell: !fs.existsSync(electronExe) });
            child.on('close', (code) => {
                if (code === 0) console.log('✅ [OTO-YÜKLEME] Kuponlar Nesine hesabına başarıyla yüklendi.');
                else console.warn(`⚠️ [OTO-YÜKLEME] Nesine yükleyici ${code} koduyla tamamlandı.`);
                resolve();
            });
            child.on('error', (err) => {
                console.warn('⚠️ [OTO-YÜKLEME] Başlatılamadı:', err.message);
                resolve();
            });
        });
    }
}

main().catch(err => {
    console.error('Kritik Hata:', err);
    process.exit(1);
});
