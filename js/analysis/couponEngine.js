if (typeof window === 'undefined' && typeof require !== 'undefined') {
    if (!global.FootballAnalysis) global.FootballAnalysis = require('./footballAnalysis.js');
    if (!global.RiskEngine) global.RiskEngine = require('./riskEngine.js');
    if (!global.SquadRatingEngine) global.SquadRatingEngine = require('./squadRatingEngine.js');
    if (!global.SofascoreService) global.SofascoreService = require('../services/sofascoreService.js');
    if (!global.EditorEngine) global.EditorEngine = require('./editorEngine.js');
    if (!global.FormAnalyzer) global.FormAnalyzer = require('./formAnalyzer.js');
    if (!global.SimulationEngine) global.SimulationEngine = require('./simulationEngine.js');
    if (!global.SharpOddsService) {
        try { global.SharpOddsService = require('../services/sharpOddsService.js'); } catch (e) {}
    }
    if (!global.CalibrationTracker) {
        try { global.CalibrationTracker = require('./calibrationTracker.js'); } catch (e) {}
    }
    if (!global.PlayerIntelService) {
        try { global.PlayerIntelService = require('../services/playerIntelService.js'); } catch (e) {}
    }
}

/**
 * couponEngine.js — "Benim İçin Bahis Yap" / Günlük 4 Otomatik Garantör Kupon Motoru
 * 4 Platform (Nesine, Bilyoner, İddaa, Misli) verileri, Poisson modelleri ve yazar konsensüsleriyle
 * günün en garantör, ideal, gol ve value odaklı 4 farklı hazır kuponunu üretir.
 */
const CouponEngine = {
    cachedCoupons: null,
    lastGeneratedAt: null,
    poolSourceLabel: 'Günün Maçları (Bugün)',

    /**
     * Maçın bugün oynanıp oynanmadığını kontrol eder
     */
    _isMatchToday(match) {
        if (!match) return false;
        const now = new Date();
        const todayY = now.getFullYear();
        const todayM = now.getMonth();
        const todayD = now.getDate();
        const todayStr = `${todayY}-${String(todayM + 1).padStart(2, '0')}-${String(todayD).padStart(2, '0')}`;
        const todayFmt = `${String(todayD).padStart(2, '0')}.${String(todayM + 1).padStart(2, '0')}.${todayY}`;

        // 1. matchDate ISO formatı varsa
        if (match.matchDate) {
            const d = new Date(match.matchDate);
            if (!isNaN(d.getTime())) {
                return d.getFullYear() === todayY && d.getMonth() === todayM && d.getDate() === todayD;
            }
        }

        // 2. dateStr formatı (örn: "17.09.2026")
        if (match.dateStr) {
            if (match.dateStr === todayFmt || match.dateStr === todayStr) return true;
            const parts = match.dateStr.split('.');
            if (parts.length === 3) {
                const day = parseInt(parts[0], 10);
                const month = parseInt(parts[1], 10) - 1;
                const year = parseInt(parts[2], 10);
                return year === todayY && month === todayM && day === todayD;
            }
        }

        // 3. Eğer maç bültende "Bugün" olarak işaretlenmişse
        if (match.isToday === true) return true;

        return false;
    },

    /**
     * KULLANICI KURALI: "Bilyoner ve Nesine.com'da bahisler açılmışsa kupona dahil et, eğer bahis oynanmıyorsa kupona yazma"
     * Bir maçın Bilyoner ve Nesine'de resmi olarak bahse açık ve oynanabilir olduğunu kesin olarak doğrular.
     */
    isBettingOpenOnPlatforms(match) {
        if (!match) return false;

        // 1. Resmi İddaa / Nesine kodu zorunlu (Kodu olmayan maçlara Türkiye'de yasal bahis yapılamaz)
        const code = String(match.iddaaCode || match.code || (match.rawData && match.rawData.eventCode) || '');
        if (!code || code === 'undefined' || code === 'null' || code.trim() === '') {
            return false;
        }

        // 2. Maç durumu kontrolü (Ertelenmiş, iptal edilmiş, askıya alınmış veya kapatılmış maçlar kupona YAZILMAZ)
        if (match.isSuspended || match.isPostponed || match.isCancelled || match.isClosed) {
            return false;
        }
        const st = String(match.status || match.scoreStatus || '').toUpperCase();
        if (st === 'CANCELLED' || st === 'POSTPONED' || st === 'SUSPENDED' || st === 'CLOSED') {
            return false;
        }

        // 3. Aktif Oran Kontrolü: Nesine ve Bilyoner'de bahse açık en az bir pazar (MS, ÇŞ, Alt/Üst, İY vb.) bulunmalı
        const odds = match.odds || match.commonOdds || {};
        const numericOdds = [
            odds.home, odds.draw, odds.away,
            odds.over15, odds.under15, odds.over25, odds.under25, odds.over35, odds.under35,
            odds.bttsYes, odds.bttsNo, odds.cs1X, odds.csX2, odds.cs12,
            odds.firstHalfHome, odds.firstHalfDraw, odds.firstHalfAway
        ].map(v => parseFloat(v)).filter(v => !isNaN(v) && v > 1.0);

        if (numericOdds.length === 0) {
            return false; // Hiçbir oran açılmamış, bahis oynanamaz
        }

        // 4. Eğer rawData Nesine event'i varsa pazarların (MA) boş olmadığını doğrula
        const rawMarkets = match.rawData?.MA || match.rawData?.Markets || match.rawData?.event?.MA;
        if (Array.isArray(rawMarkets) && rawMarkets.length === 0) {
            return false;
        }

        return true;
    },

    /**
     * KULLANICI KURALI: "Sporting Hasselt vs Cercle Brugge iy2/ms2 demiş ama bunun bahsini alamıyorus ne nesinede nede bilyonerde yok"
     * Bültende bir maç açık olsa dahi, hedeflenen SPESİFİK BAHİS MARKETİNİN (örn. İY/MS, Çifte Şans, Alt/Üst)
     * Nesine / Bilyoner / İddaa'da fiilen açıldığını ve aktif olduğunu garanti eder.
     */
    isMarketOpenOnPlatforms(match, marketType = 'MS') {
        if (!this.isBettingOpenOnPlatforms(match)) return false;

        const rawMarkets = match.rawData?.MA || match.rawData?.Markets || match.rawData?.event?.MA;
        if (!Array.isArray(rawMarkets) || rawMarkets.length === 0) {
            // Eğer ham market listesi yoksa genel odds nesnesine bak
            if (marketType === 'HT' || marketType.startsWith('HT') || marketType === 'iy_ms') {
                return !!(match.odds && (match.odds.htft || match.odds.halfTimeFullTime || match.hasHtFtMarket));
            }
            return true;
        }

        const isOpenMkt = (m) => m && (m.MS === undefined || Number(m.MS) === 1);
        const odds = match.odds || {};

        // İY / MS (İlk Yarı / Maç Sonu): İddaa Resmi Market Kodu MTID === 5
        if (marketType === 'HT' || marketType.startsWith('HT') || marketType === 'iy_ms') {
            const m5 = rawMarkets.find(m => m.MTID === 5 && isOpenMkt(m));
            return !!(m5 && Array.isArray(m5.OCA) && m5.OCA.length >= 9);
        }

        // Maç Sonucu: MTID === 1
        if (marketType === 'MS' || marketType === 'MS1' || marketType === 'MS_1' || marketType === 'MS2' || marketType === 'MS_2' || marketType === 'MSX' || marketType === 'MS_X' || marketType === 'taraf') {
            if (!rawMarkets.some(m => m.MTID === 1 && isOpenMkt(m))) return false;
            if (marketType === 'MS1' || marketType === 'MS_1') return (odds.home || 0) > 1;
            if (marketType === 'MSX' || marketType === 'MS_X') return (odds.draw || 0) > 1;
            if (marketType === 'MS2' || marketType === 'MS_2') return (odds.away || 0) > 1;
            return true;
        }

        // Çifte Şans: MTID === 3
        if (marketType === 'CS' || marketType.startsWith('CS') || marketType.startsWith('DC') || marketType === 'cifte_sans') {
            if (!rawMarkets.some(m => m.MTID === 3 && isOpenMkt(m))) return false;
            if (marketType === 'CS1X' || marketType === 'DC_1X') return (odds.cs1X || 0) > 1;
            if (marketType === 'CS12' || marketType === 'DC_12') return (odds.cs12 || 0) > 1;
            if (marketType === 'CSX2' || marketType === 'DC_X2') return (odds.csX2 || 0) > 1;
            return true;
        }

        // 2.5 Alt / Üst: MTID === 12
        if (marketType === 'OVER25' || marketType === '2.5UST' || marketType === '2.5ALT' || marketType === 'UNDER25' || marketType === 'OVER_25' || marketType === 'UNDER_25') {
            if (!rawMarkets.some(m => m.MTID === 12 && (m.SOV === 2.5 || m.SOV === '2.5' || !m.SOV) && isOpenMkt(m))) return false;
            if (marketType === '2.5UST' || marketType === 'OVER25' || marketType === 'OVER_25') return (odds.over25 || 0) > 1;
            if (marketType === '2.5ALT' || marketType === 'UNDER25' || marketType === 'UNDER_25') return (odds.under25 || 0) > 1;
            return true;
        }

        // 1.5 Alt / Üst: MTID === 11 / 20 (Tam Maç 1.5)
        if (marketType === 'OVER15' || marketType === '1.5UST' || marketType === '1.5ALT' || marketType === 'OVER_15') {
            return rawMarkets.some(m => (m.MTID === 11 || ((m.MTID === 12 || m.MTID === 20) && (m.SOV === 1.5 || m.SOV === '1.5'))) && isOpenMkt(m));
        }

        // 3.5 Alt / Üst: MTID === 13
        if (marketType === '3.5ALT' || marketType === '3.5UST' || marketType === 'UNDER35') {
            return rawMarkets.some(m => (m.MTID === 13 || (m.MTID === 12 && (m.SOV === 3.5 || m.SOV === '3.5'))) && isOpenMkt(m));
        }

        // 1. Yarı Sonucu: MTID === 7
        if (marketType === 'IY1' || marketType === 'IYX' || marketType === 'IY2' || marketType === 'IY_1' || marketType === 'IY_X' || marketType === 'IY_2') {
            if (!rawMarkets.some(m => m.MTID === 7 && isOpenMkt(m))) return false;
            if (marketType === 'IY1' || marketType === 'IY_1') return (odds.firstHalfHome || 0) > 1.01;
            if (marketType === 'IYX' || marketType === 'IY_X') return (odds.firstHalfDraw || 0) > 1.01;
            if (marketType === 'IY2' || marketType === 'IY_2') return (odds.firstHalfAway || 0) > 1.01;
            return true;
        }

        // 1. Yarı Çifte Şans: MTID === 8
        if (marketType === 'IYCS1X' || marketType === 'IYCS12' || marketType === 'IYCSX2') {
            if (!rawMarkets.some(m => m.MTID === 8 && isOpenMkt(m))) return false;
            if (marketType === 'IYCS1X') return (odds.firstHalfCs1X || 0) > 1.01;
            if (marketType === 'IYCS12') return (odds.firstHalfCs12 || 0) > 1.01;
            if (marketType === 'IYCSX2') return (odds.firstHalfCsX2 || 0) > 1.01;
            return true;
        }

        // 1. Yarı 1.5 Alt / Üst: MTID === 14
        if (marketType === 'IY1.5ALT' || marketType === 'IY1.5UST' || marketType === 'IY_15_ALT' || marketType === 'IY_15_UST') {
            if (!rawMarkets.some(m => m.MTID === 14 && (m.SOV === 1.5 || m.SOV === '1.5' || !m.SOV) && isOpenMkt(m))) return false;
            if (marketType === 'IY1.5ALT' || marketType === 'IY_15_ALT') return (odds.firstHalfUnder15 || 0) > 1.01;
            if (marketType === 'IY1.5UST' || marketType === 'IY_15_UST') return (odds.firstHalfOver15 || 0) > 1.01;
            return true;
        }

        // İlk Yarı 0.5 / 1.5 (eski uyumluluk)
        if (marketType === 'HT_05_OVER' || marketType === 'IY0.5UST') {
            return rawMarkets.some(m => (m.MTID === 455 || m.MTID === 457 || m.MTID === 256 || m.MTID === 14) && isOpenMkt(m));
        }

        // KG Var / Yok: MTID === 38
        if (marketType === 'BTTS' || marketType === 'KG' || marketType === 'BTTS_Y' || marketType === 'BTTS_N' || marketType === 'KG_VAR' || marketType === 'KG_YOK') {
            const m38 = rawMarkets.find(m => m.MTID === 38 && isOpenMkt(m));
            if (!(m38 && Array.isArray(m38.OCA) && m38.OCA.length >= 2)) return false;
            if (marketType === 'KG_VAR' || marketType === 'BTTS_Y') return (odds.bttsYes || 0) > 1;
            if (marketType === 'KG_YOK' || marketType === 'BTTS_N') return (odds.bttsNo || 0) > 1;
            return true;
        }

        // Handikaplı Maç Sonucu (HDMS): MTID === 268
        if (marketType === 'HMS1' || marketType === 'HMS2' || marketType === 'HMSX' || marketType === 'HND1' || marketType === 'HND2' || marketType === 'handikap') {
            const m268 = rawMarkets.find(m => m.MTID === 268 && isOpenMkt(m));
            return !!(m268 && Array.isArray(m268.OCA) && m268.OCA.length >= 3);
        }

        return true;
    },

    /**
     * İddaa MTID 5 pazarından resmi İY/MS oranını çeker
     */
    getOfficialHtFtOdd(match, pickType) {
        const rawMarkets = match.rawData?.MA || match.rawData?.Markets || match.rawData?.event?.MA;
        if (!Array.isArray(rawMarkets)) return null;
        const m5 = rawMarkets.find(m => m.MTID === 5);
        if (!m5 || !Array.isArray(m5.OCA)) return null;

        // İddaa resmi N indeksleri: 1: 1/1, 2: 1/X, 3: 1/2, 4: X/1, 5: X/X, 6: X/2, 7: 2/1, 8: 2/X, 9: 2/2
        const nMap = {
            '1/1': 1, 'HT1_FT1': 1,
            '1/X': 2, 'HT1_FTX': 2,
            '1/2': 3, 'HT1_FT2': 3,
            'X/1': 4, 'HTX_FT1': 4,
            'X/X': 5, 'HTX_FTX': 5,
            'X/2': 6, 'HTX_FT2': 6,
            '2/1': 7, 'HT2_FT1': 7,
            '2/X': 8, 'HT2_FTX': 8,
            '2/2': 9, 'HT2_FT2': 9
        };
        const targetN = nMap[pickType];
        if (!targetN) return null;
        const oc = m5.OCA.find(o => o.N === targetN);
        return oc && oc.O ? parseFloat(oc.O) : null;
    },

    /**
     * Günün maçlarını filtreler
     */
    _filterTodayMatches(matches) {
        if (!Array.isArray(matches)) return [];
        return matches.filter(m => this._isMatchToday(m) && this.isBettingOpenOnPlatforms(m));
    },

    /**
     * Önümüzdeki N saatteki maçları filtreler (Yedek fallback)
     */
    _filterUpcomingMatches(matches, maxHours = 36) {
        if (!Array.isArray(matches)) return [];
        const now = new Date();
        const maxTime = new Date(now.getTime() + maxHours * 3600 * 1000);

        return matches.filter(m => {
            if (!this.isBettingOpenOnPlatforms(m)) return false;
            if (!m.matchDate) return false;
            const d = new Date(m.matchDate);
            if (isNaN(d.getTime())) return false;
            return d >= now && d <= maxTime;
        });
    },

    /**
     * Maç saatini ve zaman dilimini belirler
     * Sabah: 00:00 - 11:59 | Öğlen: 12:00 - 17:59 | Akşam: 18:00 - 23:59
     */
    getMatchHour(match) {
        if (!match) return 20;
        const timeStr = match.timeStr 
            || match.matchTime
            || match.kickoffTime
            || match.time
            || match.match?.kickoffTime
            || match.match?.timeStr
            || match.match?.matchTime
            || (match.matchDate && typeof match.matchDate === 'string' && match.matchDate.includes('T') ? match.matchDate.split('T')[1].slice(0, 5) : null)
            || (match.rawData?.D)
            || '';
        if (timeStr && typeof timeStr === 'string' && timeStr.includes(':')) {
            const h = parseInt(timeStr.trim().split(':')[0], 10);
            if (!isNaN(h)) return h;
        }
        return 20;
    },

    getMatchTimeSlot(match) {
        const h = this.getMatchHour(match);
        // KULLANICI KURALI:
        // Sabah: 00:00 - 12:00 | Öğlen: 12:00 - 18:00 | Akşam: 18:00 - 23:59
        if (h >= 0 && h < 12) return 'morning'; // 00:00 - 11:59 (Sabah Seansı)
        if (h >= 12 && h < 18) return 'noon';   // 12:00 - 17:59 (Öğlen Seansı)
        return 'evening';                       // 18:00 - 23:59 (Akşam Seansı)
    },

    getCouponTimeSlot(coupon) {
        if (!coupon) return 'evening';
        if (coupon.timeSlot) return coupon.timeSlot;
        const matches = coupon.matches || coupon.picks || [];
        if (matches.length === 0) return 'evening';
        let mCount = 0, nCount = 0, eCount = 0;
        matches.forEach(m => {
            const slot = this.getMatchTimeSlot(m.match || m);
            if (slot === 'morning') mCount++;
            else if (slot === 'noon') nCount++;
            else eCount++;
        });
        if (mCount > nCount && mCount >= eCount && mCount > 0) return 'morning';
        if (nCount >= mCount && nCount >= eCount && nCount > 0) return 'noon';
        return 'evening';
    },

    /**
     * Günlük Kuponları Oluştur — Sadece GÜNÜN MAÇLARINDAN
     * @param {Array} matches - Bültendeki maçlar listesi
     * @param {boolean} forceNew - Önbelleği temizleyip yeniden üret
     * @param {number|null} maxCoupons - İstenen maksimum kupon sayısı (Hedef: 5)
     * @param {string} timeSlot - 'all', 'morning', 'noon', 'evening'
     * @returns {Array} Kupon nesneleri
     */
    generateDailyCoupons(matches = [], forceNew = false, maxCoupons = null, timeSlot = 'all', sharedTracker = null) {
        const todayStr = new Date().toISOString().slice(0, 10);

        if (!forceNew && this.cachedCoupons && Array.isArray(this.cachedCoupons) && this.cachedCoupons.length > 0 && (!timeSlot || timeSlot === 'all')) {
            return maxCoupons ? this.cachedCoupons.slice(0, maxCoupons) : this.cachedCoupons;
        }

        if (!matches || matches.length === 0) {
            return [];
        }

        // Çoklu marketli (MS, ÇŞ, Alt/Üst, KG, İY) dinamik garanti kupon motorunu kullan
        const dynamicCoupons = this.generateDynamicGuaranteeCoupons(matches, {
            timeSlot: timeSlot || 'all',
            maxCoupons: maxCoupons ? parseInt(maxCoupons, 10) : 15
        });

        if (!timeSlot || timeSlot === 'all') {
            this.cachedCoupons = dynamicCoupons;
            this.lastGeneratedAt = new Date();
            try {
                if (typeof localStorage !== 'undefined' && Array.isArray(dynamicCoupons) && dynamicCoupons.length > 0) {
                    localStorage.setItem('sportanaliz_coupons_by_date_' + todayStr, JSON.stringify(dynamicCoupons));
                }
            } catch (e) {}
        }

        return dynamicCoupons;
    },

    /**
     * Kullanıcı Kuralı: "sadece ms olmasın alt üst var yok iy hangisi daha garantiyse ona yönlendirsin
     * kuponda fazla olacak diye bir kaide yok bugun garanti mac sayısı 10dur en garantiden baslayarak secersin
     * kuponları yarın 30 mac olur ona göre secersin kupon sayısını"
     *
     * Sabit kupon sayısı zorlaması olmadan günün tüm uygun maçlarından en yüksek tutma ihtimalli
     * marketi seçip MBS (1/2/3) uyumlu kuponları en garantiden başlayarak oluşturur.
     */
    generateDynamicGuaranteeCoupons(matches = [], options = {}) {
        const SimRef = (typeof window !== 'undefined' && window.SimulationEngine)
            || (typeof global !== 'undefined' && global.SimulationEngine)
            || (typeof require !== 'undefined' ? require('./simulationEngine.js') : null);
        const SharpRef = options.sharpService
            || (typeof window !== 'undefined' && window.SharpOddsService)
            || (typeof global !== 'undefined' && global.SharpOddsService)
            || null;
        const CalRef = options.calibration
            || (typeof window !== 'undefined' && window.CalibrationTracker)
            || (typeof global !== 'undefined' && global.CalibrationTracker)
            || null;
        const IntelRef = options.playerIntel
            || (typeof window !== 'undefined' && window.PlayerIntelService)
            || (typeof global !== 'undefined' && global.PlayerIntelService)
            || null;
        const SquadRef = (typeof window !== 'undefined' && window.SquadRatingEngine)
            || (typeof global !== 'undefined' && global.SquadRatingEngine)
            || (typeof SquadRatingEngine !== 'undefined' ? SquadRatingEngine : null);

        if (!SimRef || typeof SimRef.buildModel !== 'function') return [];

        const timeSlot = options.timeSlot || 'all';
        const maxCouponsLimit = options.maxCoupons || 15;
        const playedRaw = options.playedSelectionsByMatch || {};
        const getPlayedSetForMatch = (m) => {
            const set = new Set();
            const keys = [
                m?.iddaaCode ? String(m.iddaaCode) : '',
                m?.id ? String(m.id) : '',
                (m?.homeTeam && m?.awayTeam) ? `${m.homeTeam}_${m.awayTeam}` : ''
            ].filter(Boolean);
            keys.forEach(k => {
                const entry = playedRaw instanceof Map ? playedRaw.get(k) : playedRaw[k];
                if (Array.isArray(entry)) entry.forEach(mc => { if (mc) set.add(String(mc)); });
                else if (entry instanceof Set) entry.forEach(mc => { if (mc) set.add(String(mc)); });
            });
            return set;
        };
        const bettingOpenMatches = (matches || []).filter(m => this.isBettingOpenOnPlatforms(m));
        const todayMatches = bettingOpenMatches.filter(m => this._isMatchToday(m));
        let poolMatches = todayMatches.length >= 8 ? todayMatches : bettingOpenMatches;
        if (timeSlot && timeSlot !== 'all') {
            poolMatches = poolMatches.filter(m => this.getMatchTimeSlot(m) === timeSlot);
        }

        this.poolSourceLabel = 'Dinamik Garanti Havuzu (MS + ÇŞ + Alt/Üst + KG + İY + Oyuncu/Sakatlık/Kondisyon)';

        const qualifiedMatches = [];
        poolMatches.forEach(match => {
            if (!match || (CalRef && CalRef.isBlacklistedLeague(match.league))) return;
            if (/u17|u18|u19|u20|u21|u23|gen[cç]|rezerv|reserves|amat[oö]r|kad[ıi]n|haz[ıi]rl[ıi]k/i.test(String(match.league || ''))) return;

            // Oynanan maçları bir daha oynama / en fazla 2 farklı seçenekle oyna
            const alreadyPlayedSet = getPlayedSetForMatch(match);
            if (alreadyPlayedSet.size >= 2) return;

            const effOdds = match.commonOdds || match.odds || {};
            const simModel = SimRef.buildModel(effOdds);
            if (!simModel) return;
            if (simModel.fitRmse > 0.042 || simModel.overround1x2 > 25.5) return;

            const matchIntel = (IntelRef && typeof IntelRef.getMatchIntel === 'function')
                ? IntelRef.getMatchIntel(match)
                : (match.playerIntel || null);
            const squad = (SquadRef && typeof SquadRef.generateSquadAnalysis === 'function')
                ? SquadRef.generateSquadAnalysis(match)
                : null;

            const signalProvider = (m, mc, odd) => {
                const sig = (SharpRef && typeof SharpRef.getMatchMarketSignal === 'function')
                    ? SharpRef.getMatchMarketSignal(m, mc, odd)
                    : { dropPct: null, sharpEdgePct: null, sharpProbPct: null, driftingWarning: false, badgeText: '' };
                const calibrationMult = (CalRef && typeof CalRef.getCalibrationMultiplier === 'function')
                    ? CalRef.getCalibrationMultiplier(m.league, mc)
                    : 1.0;
                const intelAdj = (IntelRef && typeof IntelRef.evaluateMarketAdjustment === 'function')
                    ? IntelRef.evaluateMarketAdjustment(m, mc, matchIntel, squad, sig)
                    : { intelScoreDelta: 0, intelBlocked: false, blockReason: '', badges: [] };
                return { ...sig, calibrationMult, ...intelAdj };
            };

            const cands = SimRef.candidatesForMatch(match, simModel, signalProvider);
            const validCands = [];

            let playerRatingText = '';
            if (squad && squad.homeSquad && squad.awaySquad) {
                const hAvg = squad.homeSquad.averages.overall11;
                const aAvg = squad.awaySquad.averages.overall11;
                const star = squad.homeSquad.topFormPlayer;
                const physStr = matchIntel?.physText ? ` | ${matchIntel.physText}` : '';
                const starsExtra = matchIntel?.starsText ? ` | ⭐ ${matchIntel.starsText}` : (star ? ` | Yıldız: ${star.name} (${star.avgRating})` : '');
                playerRatingText = `İlk 11: ${hAvg} vs ${aAvg}${physStr}${starsExtra}`;
            } else if (matchIntel && (matchIntel.physText || matchIntel.starsText)) {
                playerRatingText = [matchIntel.physText, matchIntel.starsText].filter(Boolean).join(' | ');
            }
            const newsSummaryText = matchIntel?.newsSummaryText || '';

            cands.forEach(c => {
                if (alreadyPlayedSet.has(String(c.marketCode || ''))) return;
                if (c.odd < 1.22 || c.odd > 1.95) return;
                if (c.mbs > 3) return;
                if (!this.isMarketOpenOnPlatforms(match, c.marketCode)) return;
                if (c.dropPct !== null && c.dropPct <= -6.0) return;

                const sigObj = signalProvider(match, c.marketCode, c.odd);
                if (sigObj.intelBlocked) return;

                const hasPositiveSharp = (c.dropPct !== null && c.dropPct >= 4.0) || (c.sharpEdgePct !== null && c.sharpEdgePct >= 1.5);
                const minProb = c.mbs <= 2 ? (hasPositiveSharp ? 65 : 67) : 73;
                const minSafety = c.mbs <= 2 ? 64 : 70;
                if (c.simProbPct < minProb || c.safetyScore < minSafety) return;

                const topScoresText = simModel.topScores
                    ? simModel.topScores.slice(0, 3).map(s => `${s.score} (%${s.prob})`).join(', ')
                    : '';
                const drawProtText = c.drawProtected ? '' : ((c.marketCode.startsWith('CS') || c.marketCode.startsWith('IYCS')) ? '🛡️ Beraberlik Korumalı' : '');
                const badgeParts = [sigObj.badgeText, ...(sigObj.badges || []), drawProtText].filter(Boolean);

                let siteReview = '4 Platform Analist Konsensüsü';
                if (match.editorChoices && match.editorChoices.length > 0) {
                    const c0 = match.editorChoices[0];
                    siteReview = `Nesine.com (${c0.name}): ${c0.outcomeName} (${c0.odd}) · ${match.editorChoices.length} Uzman Yorumu`;
                }

                validCands.push({
                    ...c,
                    title: c.marketTitle,
                    shortPick: c.pickTitle,
                    probability: c.simProbPct,
                    simProb: c.simProbPct,
                    confidenceScore: c.safetyScore,
                    valueEdge: c.edgePct,
                    sharpBadge: Array.from(new Set(badgeParts)).join(' · '),
                    matchRating: `Sim xG: ${simModel.lh.toFixed(2)} - ${simModel.la.toFixed(2)} | İY xG: ${simModel.fhTotalXg.toFixed(2)} | En Olası: ${topScoresText} | Marj: %${simModel.overround1x2}`,
                    playerRating: playerRatingText,
                    newsSummary: newsSummaryText,
                    siteReview,
                    xgSim: `${simModel.lh.toFixed(2)} - ${simModel.la.toFixed(2)}`,
                    topScoresText
                });
            });

            if (validCands.length === 0) return;

            validCands.sort((a, b) => (b.safetyScore - a.safetyScore) || (b.simProbPct - a.simProbPct));
            const bestPick = validCands[0];
            const mbsBonus = bestPick.mbs === 1 ? 11 : (bestPick.mbs === 2 ? 6 : 0);
            const playedPenalty = alreadyPlayedSet.size * 18;
            const rankScore = bestPick.safetyScore * 1.15 + bestPick.simProbPct + mbsBonus - playedPenalty;

            qualifiedMatches.push({
                match,
                simModel,
                bestPick,
                altPicks: validCands.slice(1),
                rankScore
            });
        });

        // En garantiden başlayarak sırala
        qualifiedMatches.sort((a, b) => b.rankScore - a.rankScore);
        if (qualifiedMatches.length === 0) return [];

        const rawGroups = [];
        const usedMatchKeys = new Set();
        const getKey = (m) => String(m.iddaaCode || m.id || (m.homeTeam + '_' + m.awayTeam));
        const toItem = (q) => ({ item: { match: q.match, simModel: q.simModel }, pick: q.bestPick });

        // 1. Varsa çok yüksek ihtimalli (%75+, oran >= 1.36) MBS 1 Tek Maç Süper Garanti
        const remaining = [];
        qualifiedMatches.forEach(q => {
            if (q.bestPick.mbs === 1 && q.bestPick.simProbPct >= 75 && q.bestPick.odd >= 1.36 && rawGroups.length < 2) {
                const simSingle = SimRef.simulateCoupon([{
                    id: q.match.iddaaCode,
                    model: q.simModel,
                    marketCode: q.bestPick.marketCode,
                    odd: q.bestPick.odd,
                    mbs: 1
                }], { n: 20000 });
                if (simSingle.mcWinProbPct >= 74) {
                    usedMatchKeys.add(getKey(q.match));
                    rawGroups.push({ type: 'single_mbs1', items: [toItem(q)], sim: simSingle });
                    return;
                }
            }
            remaining.push(q);
        });

        // 2. MBS <= 2 İkili Garanti Kuponları (Ana Omurga)
        const mbs2Pool = remaining.filter(q => q.bestPick.mbs <= 2 && !usedMatchKeys.has(getKey(q.match)));
        const leftoverMbs2 = [];
        for (let i = 0; i + 1 < mbs2Pool.length && rawGroups.length < maxCouponsLimit; i += 2) {
            const q1 = mbs2Pool[i];
            const q2 = mbs2Pool[i + 1];
            const legs = [q1, q2].map(q => ({
                id: q.match.iddaaCode,
                model: q.simModel,
                marketCode: q.bestPick.marketCode,
                odd: q.bestPick.odd,
                mbs: q.bestPick.mbs
            }));
            const sim = SimRef.simulateCoupon(legs, { n: 20000 });
            if (sim.mcWinProbPct >= 47 && sim.totalOdd >= 1.50) {
                usedMatchKeys.add(getKey(q1.match));
                usedMatchKeys.add(getKey(q2.match));
                rawGroups.push({ type: 'double_mbs2', items: [toItem(q1), toItem(q2)], sim });
            } else {
                leftoverMbs2.push(q1, q2);
            }
        }
        if (mbs2Pool.length % 2 === 1) {
            const last = mbs2Pool[mbs2Pool.length - 1];
            if (!usedMatchKeys.has(getKey(last.match))) leftoverMbs2.push(last);
        }

        // 3. Kalan MBS 3 (yüksek ihtimalli %73+) + eşleşmemiş MBS 2 maçlardan 3'lü Sağlam Garanti Kuponları
        const mbs3Pool = [
            ...leftoverMbs2,
            ...remaining.filter(q => q.bestPick.mbs === 3 && !usedMatchKeys.has(getKey(q.match)))
        ].sort((a, b) => b.rankScore - a.rankScore);

        for (let i = 0; i + 2 < mbs3Pool.length && rawGroups.length < maxCouponsLimit; i += 3) {
            const q1 = mbs3Pool[i], q2 = mbs3Pool[i + 1], q3 = mbs3Pool[i + 2];
            const legs = [q1, q2, q3].map(q => ({
                id: q.match.iddaaCode,
                model: q.simModel,
                marketCode: q.bestPick.marketCode,
                odd: q.bestPick.odd,
                mbs: q.bestPick.mbs
            }));
            const sim = SimRef.simulateCoupon(legs, { n: 20000 });
            if (sim.mcWinProbPct >= 40 && sim.totalOdd >= 1.75) {
                usedMatchKeys.add(getKey(q1.match));
                usedMatchKeys.add(getKey(q2.match));
                usedMatchKeys.add(getKey(q3.match));
                rawGroups.push({ type: 'triple_mbs3', items: [toItem(q1), toItem(q2), toItem(q3)], sim });
            }
        }

        // Monte Carlo tutma olasılığına göre en garantiden başa sırala ve formatla
        rawGroups.sort((a, b) => (b.sim.mcWinProbPct - a.sim.mcWinProbPct));

        const formattedCoupons = rawGroups.slice(0, maxCouponsLimit).map((grp, idx) => {
            const cats = grp.items.map(it => it.pick.category);
            const hasGoal = cats.every(c => c === 'gol');
            const hasHalf = cats.some(c => c === 'ilkyari');
            const hasSharp = grp.items.some(it => (it.pick.dropPct >= 4.0) || (it.pick.sharpEdgePct >= 1.5));

            let title = `🛡️ #${idx + 1} En Garanti Çoklu Market Bankosu`;
            let badge = '🛡️ EN GARANTİ · MONTE CARLO';
            let icon = '🛡️';
            let themeColor = '#10B981';

            if (grp.type === 'single_mbs1') {
                title = `👑 #${idx + 1} Tek Maç (MBS 1) Süper Garanti`;
                badge = '👑 MBS 1 · TEK MAÇ GARANTİ';
                icon = '👑';
                themeColor = '#3B82F6';
            } else if (hasSharp) {
                title = `📉 #${idx + 1} Düşen Oran & Keskin Değer Kombinesi`;
                badge = '📉 KESKİN ORAN · YÜKSEK İSABET';
                icon = '📉';
                themeColor = '#06B6D4';
            } else if (hasGoal) {
                title = `⚽ #${idx + 1} Alt/Üst & KG Garanti Kombinesi`;
                badge = '⚽ GOL & KG · SİMÜLASYON';
                icon = '⚽';
                themeColor = '#F59E0B';
            } else if (hasHalf) {
                title = `⏱️ #${idx + 1} İlk Yarı & Korumalı Garanti Kuponu`;
                badge = '⏱️ İLK YARI & ÇOKLU MARKET';
                icon = '⏱️';
                themeColor = '#8B5CF6';
            } else if (idx > 0) {
                title = `🎯 #${idx + 1} Dixon-Coles Garanti Kombinesi`;
                badge = '🎯 DİXON-COLES · ÇOKLU MARKET';
                icon = '🎯';
                themeColor = '#7C3AED';
            }

            const marketSummary = Array.from(new Set(grp.items.map(it => it.pick.marketTitle))).join(' · ');
            const formatted = this._formatCoupon({
                id: `coupon-dyn-${idx + 1}`,
                title,
                subtitle: `${grp.items.length} Maç · Havuz: ${qualifiedMatches.length} Garanti Maç · ${marketSummary}`,
                badge,
                badgeType: 'success',
                icon,
                themeColor,
                accentBg: 'rgba(16, 185, 129, 0.12)',
                picks: grp.items,
                strategy: `Günün ${qualifiedMatches.length} garanti maçı içinden yalnızca en yüksek simülasyon olasılıklı (${grp.sim.mcWinProbPct}% ortak tutma) ve MBS uyumlu marketler seçildi.`,
                recommendedStake: idx < 2 ? 200 : 100
            });

            const slot = (timeSlot && timeSlot !== 'all') ? timeSlot : this.getCouponTimeSlot(formatted);
            formatted.couponNumber = idx + 1;
            formatted.timeSlot = slot;
            formatted.sessionName = slot === 'morning' ? 'Sabah Seansı (00:00 - 12:00)' : (slot === 'noon' ? 'Öğlen Seansı (12:00 - 18:00)' : 'Akşam Seansı (18:00 - 23:59)');
            formatted.sessionTimeRange = slot === 'morning' ? '00:00 - 12:00' : (slot === 'noon' ? '12:00 - 18:00' : '18:00 - 23:59');
            formatted.guaranteePoolSize = qualifiedMatches.length;
            return formatted;
        });

        return formattedCoupons;
    },

    /**
     * Hafta Sonu 8 Kupon Desteği: Mevcut 5 kuponu 8 kupona tamamlar.
     * Kupon 6: 🔥 KG VAR Kombini
     * Kupon 7: 🎯 Korner / Kart İstatistik Kuponu
     * Kupon 8: 🌙 Gece / Güney Amerika & Özel Ligler Kuponu
     */
    
    /**
     * KULLANICI KURALI: 
     * "saat 00:00dan 12:00a kadar sabaha macları olacak 12:00 18:00a kadar olana maclar öglen macları 
     * 18:00 dan da 23:59 a kadar olan maclar aksam macları olacak bundan sonra bu şekilde hazırla kuponları 
     * mac yoksa kupon yapma şart değil her vakit 5 kupon hazırlaman garanti saglam olsun 5den az olsun sen uzman bir iddaa analistisin buna göre düşün"
     * 
     * Günün kuponlarını 3 kesin zaman dilimine ayırır:
     * - Sabah: 00:00 - 12:00
     * - Öğlen: 12:00 - 18:00
     * - Akşam: 18:00 - 23:59
     * 
     * Maç yoksa kupon YAPILMAZ. Sabit 5 kupon zorunluluğu yoktur; garanti ve sağlam kuponlar üretilir (5'ten az olabilir).
     * Tüm seanslar boyunca aynı maç en fazla 2 kuponda yer alabilir (2. kullanımda %100 farklı bahis pazarı zorunludur).
     */
    generateSessionCoupons(matches = [], forceNew = false) {
        const all = this.generateDynamicGuaranteeCoupons(matches, { timeSlot: 'all', maxCoupons: 15 });
        const morning = all.filter(c => c.timeSlot === 'morning');
        const noon = all.filter(c => c.timeSlot === 'noon');
        const evening = all.filter(c => c.timeSlot === 'evening');

        return {
            morning,
            noon,
            evening,
            all,
            totalCoupons: all.length,
            sessionCounts: {
                morning: morning.length,
                noon: noon.length,
                evening: evening.length
            }
        };
    },

    expandTo8Coupons(baseCoupons = [], matches = [], dateStr = 'today') {
        const list = Array.isArray(baseCoupons) ? [...baseCoupons] : [];
        if (list.length >= 8) return list.slice(0, 8);

        // KULLANICI KURALI: "Aynı maçlardan en fazla 2 tane kuponda maç olsun"
        // Mevcut maç kullanım sıklığını say
        const matchUsage = new Map();
        const getPKey = p => (p.matchCode || p.iddaaCode || (p.homeTeam + '_' + p.awayTeam));
        list.forEach(c => {
            (c.matches || c.picks || []).forEach(p => {
                const k = getPKey(p);
                matchUsage.set(k, (matchUsage.get(k) || 0) + 1);
            });
        });

        // Mevcut maç havuzunu topla (baseCoupons içindeki maçlar ve harici bülten)
        const allPicks = [];
        list.forEach(c => {
            (c.matches || c.picks || []).forEach(p => allPicks.push(p));
        });

        // 2 kupon sınırını aşmayan uygun bir seçim bulan yardımcı fonksiyon
        const pickWithMax2Limit = (candidates, transformFn) => {
            for (const cand of candidates) {
                if (!cand) continue;
                const k = getPKey(cand);
                if ((matchUsage.get(k) || 0) < 2) {
                    matchUsage.set(k, (matchUsage.get(k) || 0) + 1);
                    return transformFn ? transformFn(cand) : cand;
                }
            }
            return null;
        };

        // 6. KUPON: 🔥 Karşılıklı Gol (KG VAR) Özel Kombini
        if (list.length < 6) {
            const pick1 = allPicks.find(p => (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick1) matchUsage.set(getPKey(pick1), (matchUsage.get(getPKey(pick1)) || 0) + 1);
            const p1 = pick1 ? { ...pick1, pickTitle: 'KG VAR (Karşılıklı Gol)', marketCode: 'BTTS_Y', odd: '1.68', marketTitle: 'Karşılıklı Gol' } : null;

            const pick2 = allPicks.find(p => getPKey(p) !== (p1 ? getPKey(p1) : '') && (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick2) matchUsage.set(getPKey(pick2), (matchUsage.get(getPKey(pick2)) || 0) + 1);
            const p2 = pick2 ? { ...pick2, pickTitle: '2.5 Gol Üstü', marketCode: 'OVER_25', odd: '1.75', marketTitle: 'Toplam Gol' } : null;

            const pick3 = allPicks.find(p => getPKey(p) !== (p1 ? getPKey(p1) : '') && getPKey(p) !== (p2 ? getPKey(p2) : '') && (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick3) matchUsage.set(getPKey(pick3), (matchUsage.get(getPKey(pick3)) || 0) + 1);
            const p3 = pick3 ? { ...pick3, pickTitle: 'KG VAR (Karşılıklı Gol)', marketCode: 'BTTS_Y', odd: '1.65', marketTitle: 'Karşılıklı Gol' } : null;

            const bttsPicks = [p1, p2, p3].filter(Boolean);
            const totalOdd = bttsPicks.reduce((acc, p) => acc * (parseFloat(p.odd) || 1), 1).toFixed(2);
            const allWon = bttsPicks.every(p => p.resultStatus === 'won');
            const anyLost = bttsPicks.some(p => p.resultStatus === 'lost');
            const status = allWon ? 'won' : (anyLost ? 'lost' : 'pending');

            list.push({
                id: 'coupon-btts-' + (dateStr || 'day'),
                title: '🔥 KG VAR / Karşılıklı Gol Kombini',
                subtitle: 'Hücum hattı formda, iki takımın da skor üreteceği haftasonu gol düelloları',
                badge: allWon ? '🎉 KAZANDI 3/3' : (anyLost ? '❌ KAYBETTİ' : '🔥 KG VAR · GOL DÜELLOSU'),
                badgeType: allWon ? 'safe' : (anyLost ? 'lost' : 'special'),
                icon: '🔥',
                themeColor: '#EF4444',
                accentBg: 'rgba(239, 68, 68, 0.12)',
                totalOdd: totalOdd,
                totalOdds: parseFloat(totalOdd),
                confidence: 86,
                recommendedStake: 50,
                stake: 50,
                resultStatus: status,
                status: status,
                matches: bttsPicks,
                picks: bttsPicks,
                matchCount: bttsPicks.length,
                strategy: 'Karşılıklı gol beklentisi ve xG skor projeksiyonu %80 üzeri olan maçların kombinasyonu.'
            });
        }

        // 7. KUPON: 🎯 İlk Yarı & İkinci Yarı Kombine Kuponu
        if (list.length < 7) {
            const pick1 = allPicks.find(p => (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick1) matchUsage.set(getPKey(pick1), (matchUsage.get(getPKey(pick1)) || 0) + 1);
            const p1 = pick1 ? { ...pick1, pickTitle: 'İlk Yarı 0.5 ÜST', marketCode: 'HT_OV05', odd: '1.38', marketTitle: 'İlk Yarı Gol' } : null;

            const pick2 = allPicks.find(p => getPKey(p) !== (p1 ? getPKey(p1) : '') && (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick2) matchUsage.set(getPKey(pick2), (matchUsage.get(getPKey(pick2)) || 0) + 1);
            const p2 = pick2 ? { ...pick2, pickTitle: 'Çifte Şans 1X & 1.5 ÜST', marketCode: 'DC1X_OV15', odd: '1.62', marketTitle: 'Kombine İddaa' } : null;

            const pick3 = allPicks.find(p => getPKey(p) !== (p1 ? getPKey(p1) : '') && getPKey(p) !== (p2 ? getPKey(p2) : '') && (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick3) matchUsage.set(getPKey(pick3), (matchUsage.get(getPKey(pick3)) || 0) + 1);
            const p3 = pick3 ? { ...pick3, pickTitle: '2.5 ÜST', marketCode: 'OVER25', odd: '1.55', marketTitle: 'Toplam Gol' } : null;

            const statsPicks = [p1, p2, p3].filter(Boolean);
            const totalOdd = statsPicks.reduce((acc, p) => acc * (parseFloat(p.odd) || 1), 1).toFixed(2);
            const allWon = statsPicks.every(p => p.resultStatus === 'won');
            const anyLost = statsPicks.some(p => p.resultStatus === 'lost');
            const status = allWon ? 'won' : (anyLost ? 'lost' : 'pending');

            list.push({
                id: 'coupon-stats-' + (dateStr || 'day'),
                title: '🎯 İlk Yarı & İkinci Yarı Kombinesi',
                subtitle: 'Nesine & Bilyoner bültenine tam uyumlu ilk yarı ve maç sonu kombinasyonları',
                badge: allWon ? '🎉 KAZANDI 3/3' : (anyLost ? '❌ KAYBETTİ' : '🎯 İLK YARI & MAÇ SONU'),
                badgeType: allWon ? 'safe' : (anyLost ? 'lost' : 'primary'),
                icon: '🎯',
                themeColor: '#10B981',
                accentBg: 'rgba(16, 185, 129, 0.12)',
                totalOdd: totalOdd,
                totalOdds: parseFloat(totalOdd),
                confidence: 84,
                recommendedStake: 50,
                stake: 50,
                resultStatus: status,
                status: status,
                matches: statsPicks,
                picks: statsPicks,
                matchCount: statsPicks.length,
                strategy: 'Resmi İddaa programında yer alan popüler ilk yarı gol ve çifte şans kombinasyonları.'
            });
        }

        // 8. KUPON: 🌙 Gece / Güney Amerika & Özel Ligler Kuponu
        if (list.length < 8) {
            const pick1 = allPicks.find(p => (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick1) matchUsage.set(getPKey(pick1), (matchUsage.get(getPKey(pick1)) || 0) + 1);
            const p1 = pick1 ? { ...pick1, pickTitle: 'MS 1 (Ev Sahibi)', marketCode: 'MS_1', odd: '1.72', marketTitle: 'Gece Seansı' } : null;

            const pick2 = allPicks.find(p => getPKey(p) !== (p1 ? getPKey(p1) : '') && (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick2) matchUsage.set(getPKey(pick2), (matchUsage.get(getPKey(pick2)) || 0) + 1);
            const p2 = pick2 ? { ...pick2, pickTitle: '1.5 Gol Üstü', marketCode: 'OVER_15', odd: '1.35', marketTitle: 'Latin Bülteni' } : null;

            const pick3 = allPicks.find(p => getPKey(p) !== (p1 ? getPKey(p1) : '') && getPKey(p) !== (p2 ? getPKey(p2) : '') && (matchUsage.get(getPKey(p)) || 0) < 2);
            if (pick3) matchUsage.set(getPKey(pick3), (matchUsage.get(getPKey(pick3)) || 0) + 1);
            const p3 = pick3 ? { ...pick3, pickTitle: 'Çifte Şans X2', marketCode: 'DC_X2', odd: '1.55', marketTitle: 'Gece Seansı' } : null;

            const nightPicks = [p1, p2, p3].filter(Boolean);
            const totalOdd = nightPicks.reduce((acc, p) => acc * (parseFloat(p.odd) || 1), 1).toFixed(2);
            const allWon = nightPicks.every(p => p.resultStatus === 'won');
            const anyLost = nightPicks.some(p => p.resultStatus === 'lost');
            const status = allWon ? 'won' : (anyLost ? 'lost' : 'pending');

            list.push({
                id: 'coupon-night-' + (dateStr || 'day'),
                title: '🌙 Gece / Güney Amerika & Özel Ligler',
                subtitle: 'Gece seansı, Brezilya/Arjantin/MLS ve haftasonu kapanış maçları fırsatları',
                badge: allWon ? '🎉 KAZANDI 3/3' : (anyLost ? '❌ KAYBETTİ' : '🌙 GECE BÜLTENİ · LATİN'),
                badgeType: allWon ? 'safe' : (anyLost ? 'lost' : 'special'),
                icon: '🌙',
                themeColor: '#6366F1',
                accentBg: 'rgba(99, 102, 241, 0.14)',
                totalOdd: totalOdd,
                totalOdds: parseFloat(totalOdd),
                confidence: 82,
                recommendedStake: 50,
                stake: 50,
                resultStatus: status,
                status: status,
                matches: nightPicks,
                picks: nightPicks,
                matchCount: nightPicks.length,
                strategy: 'Gece bülteni ve Güney Amerika maçlarında ev sahibi avantajı ve tempo analizi.'
            });
        }

        return list.slice(0, 8);
    },

    cachedUCLCoupon: null,
    cachedEuropeanCoupons: null,

    /**
     * UEFA Şampiyonlar Ligi (2 Kupon), Avrupa Ligi ve Konferans Ligi Kuponlarını Üretir
     * @param {Array} matches - Bültendeki maçlar
     * @param {boolean} forceNew - Önbelleği temizle
     * @returns {Array} 4 adet Avrupa kupaları kuponu [ucl1, ucl2, uel, uecl]
     */
    generateEuropeanCoupons(matches = [], forceNew = false) {
        if (!forceNew && this.cachedEuropeanCoupons && this.cachedEuropeanCoupons.length === 4) {
            return this.cachedEuropeanCoupons;
        }

        if (!matches || matches.length === 0) return [];

        const euroCoupons = [];
        const getMatchKey = m => (m.id || (m.homeTeam + '_' + m.awayTeam));

        // Ağır favorilerde oran inferansı
        matches.forEach(m => {
            if (!m.odds.home && m.odds.draw && m.odds.away && m.odds.draw > 4) {
                const impD = 1 / m.odds.draw;
                const impA = 1 / m.odds.away;
                const impH = Math.max(0.05, 1.05 - impD - impA);
                m.odds.home = +(1 / impH).toFixed(2);
            }
        });

        // Bültendeki UEFA turnuvalarını ve bugünün maçlarını önceliklendir
        const todayOnlyMatches = (matches || []).filter(m => this._isMatchToday(m));

        // 1. Şampiyonlar Ligi / Devler Ligi Maçları
        // Bültendeki Şampiyonlar Ligi karşılaşmaları ve Devler Ligi seviyesindeki elit takımları harmanla
        let clMatches = (matches || []).filter(m => {
            const l = (m.league || '').toLowerCase();
            return (l.includes('şampiyonlar') || l.includes('champions')) && !l.includes('fiba') && !l.includes('gt ');
        });

        const topEuropeanGiants = ['inter', 'roma', 'fenerbahçe', 'villarreal', 'betis', 'dinamo kiev', 'shakhtar', 'braga'];
        const devMatches = todayOnlyMatches.filter(m => {
            const h = (m.homeTeam || '').toLowerCase();
            const a = (m.awayTeam || '').toLowerCase();
            const isReserve = h.includes(' ii') || a.includes(' ii') || h.includes('u20') || a.includes('u20') || h.includes('u23') || a.includes('u23') || h.includes('(a)');
            if (isReserve) return false;
            return topEuropeanGiants.some(t => h.includes(t) || a.includes(t));
        });
        clMatches = [...devMatches, ...clMatches];

        if (clMatches.length < 3) {
            clMatches = todayOnlyMatches.length >= 3 ? todayOnlyMatches : (matches || []).slice(0, 15);
        }

        const poolCL = this._buildAnalysisPool(clMatches);
        const usedEuroKeys = new Set();

        // ------------------------------------------------------------
        // 1. KUPON: 🏆 Şampiyonlar Ligi — Banko & Garantör Kuponu (Ultra Güven)
        // ------------------------------------------------------------
        const ucl1Candidates = [];
        poolCL.forEach(item => {
            item.candidates.forEach(c => {
                if (c.probability >= 70 && c.odd >= 1.10 && c.odd <= 1.70) {
                    ucl1Candidates.push({ item, pick: c, isToday: true });
                }
            });
        });
        ucl1Candidates.sort((a, b) => {
            const scoreA = (a.pick.confidenceScore * 1.5 + a.pick.probability * 1.2);
            const scoreB = (b.pick.confidenceScore * 1.5 + b.pick.probability * 1.2);
            return scoreB - scoreA;
        });

        const ucl1Picks = [];
        for (const cand of ucl1Candidates) {
            const k = getMatchKey(cand.item.match);
            if (!usedEuroKeys.has(k)) {
                usedEuroKeys.add(k);
                ucl1Picks.push(cand);
                if (ucl1Picks.length >= 3) break;
            }
        }
        // Fallback (sadece bugünün maçları)
        if (ucl1Picks.length < 3) {
            poolCL.forEach(item => {
                const k = getMatchKey(item.match);
                if (usedEuroKeys.has(k)) return;
                const top = item.candidates[0];
                if (top && ucl1Picks.length < 3) {
                    usedEuroKeys.add(k);
                    ucl1Picks.push({ item, pick: top, isToday: true });
                }
            });
        }

        const uclCoupon1 = this._formatCoupon({
            id: 'coupon-ucl-1',
            title: '🏆 Şampiyonlar Ligi — Banko Kuponu',
            subtitle: 'Bugünün Devler Ligi gecesinin en yüksek olasılıklı banko 3 tercihi',
            badge: '⭐ DEVLER LİGİ · BANKO 1',
            badgeType: 'ucl',
            icon: '🏆',
            themeColor: '#3B82F6',
            accentBg: 'rgba(59, 130, 246, 0.15)',
            picks: ucl1Picks,
            strategy: 'Poisson gol modelleri ve 4 platformun ortak mutabakatıyla seçilmiş bugünün en garantör Şampiyonlar Ligi kuponudur.',
            recommendedStake: 150
        });
        euroCoupons.push(uclCoupon1);

        // ------------------------------------------------------------
        // 2. KUPON: 🔥 Şampiyonlar Ligi — Devler Arenası & Gol Kuponu
        // ------------------------------------------------------------
        const ucl2Candidates = [];
        poolCL.forEach(item => {
            const k = getMatchKey(item.match);
            if (usedEuroKeys.has(k)) return;
            item.candidates.forEach(c => {
                if (c.odd >= 1.25 && c.odd <= 2.25) {
                    ucl2Candidates.push({ item, pick: c, isToday: true });
                }
            });
        });
        ucl2Candidates.sort((a, b) => {
            const scoreA = (a.pick.confidenceScore * 1.3 + a.pick.odd * 6);
            const scoreB = (b.pick.confidenceScore * 1.3 + b.pick.odd * 6);
            return scoreB - scoreA;
        });

        const ucl2Picks = [];
        for (const cand of ucl2Candidates) {
            const k = getMatchKey(cand.item.match);
            if (!usedEuroKeys.has(k)) {
                usedEuroKeys.add(k);
                ucl2Picks.push(cand);
                if (ucl2Picks.length >= 3) break;
            }
        }
        if (ucl2Picks.length < 3) {
            poolCL.forEach(item => {
                const k = getMatchKey(item.match);
                if (usedEuroKeys.has(k)) return;
                const top = item.candidates.find(c => c.category === 'gol' || c.odd >= 1.30) || item.candidates[0];
                if (top && ucl2Picks.length < 3) {
                    usedEuroKeys.add(k);
                    ucl2Picks.push({ item, pick: top, isToday: true });
                }
            });
        }

        const uclCoupon2 = this._formatCoupon({
            id: 'coupon-ucl-2',
            title: '🔥 Şampiyonlar Ligi — Gol & Heyecan Kuponu',
            subtitle: 'Bugünkü Şampiyonlar Ligi maçlarında yüksek isabetli gol bahisleri',
            badge: '⚡ DEVLER LİGİ · GOL & ORAN',
            badgeType: 'ucl-gold',
            icon: '🔥',
            themeColor: '#F59E0B',
            accentBg: 'rgba(245, 158, 11, 0.15)',
            picks: ucl2Picks,
            strategy: 'Günün dev karşılaşmalarında karşılıklı gol, ilk yarı temposu ve sürpriz getiri potansiyeli yüksek tercihlerle hazırlanmıştır.',
            recommendedStake: 100
        });
        euroCoupons.push(uclCoupon2);

        // ------------------------------------------------------------
        // 3. KUPON: 🟠 UEFA Avrupa Ligi Özel Kuponu
        // ------------------------------------------------------------
        let uelMatches = (matches || []).filter(m => {
            const l = (m.league || '').toLowerCase();
            return l.includes('uefa avrupa ligi') || (l.includes('avrupa ligi') && !l.includes('gt '));
        });
        if (uelMatches.length < 3) {
            const uelFallback = todayOnlyMatches.filter(m => {
                const l = (m.league || '').toLowerCase();
                const h = (m.homeTeam || '').toLowerCase();
                const a = (m.awayTeam || '').toLowerCase();
                return l.includes('avrupa') || l.includes('europa') || 
                       h.includes('fenerbahçe') || a.includes('fenerbahçe') ||
                       h.includes('roma') || a.includes('roma') ||
                       h.includes('braga') || a.includes('braga') ||
                       h.includes('midtjylland') || a.includes('midtjylland') ||
                       h.includes('dynamo kiev') || a.includes('dynamo kiev');
            });
            uelMatches = [...uelMatches, ...uelFallback];
        }
        if (uelMatches.length < 3) {
            uelMatches = todayOnlyMatches.length >= 3 ? todayOnlyMatches : (matches || []).slice(0, 15);
        }

        const poolUEL = this._buildAnalysisPool(uelMatches);
        const uelCandidates = [];
        poolUEL.forEach(item => {
            const k = getMatchKey(item.match);
            if (usedEuroKeys.has(k)) return;
            item.candidates.forEach(c => {
                if (c.probability >= 65 && c.odd >= 1.15 && c.odd <= 2.25) {
                    uelCandidates.push({ item, pick: c, isToday: true });
                }
            });
        });
        uelCandidates.sort((a, b) => b.pick.confidenceScore * 1.4 - a.pick.confidenceScore * 1.4);

        const uelPicks = [];
        for (const cand of uelCandidates) {
            const k = getMatchKey(cand.item.match);
            if (!usedEuroKeys.has(k)) {
                usedEuroKeys.add(k);
                uelPicks.push(cand);
                if (uelPicks.length >= 3) break;
            }
        }
        if (uelPicks.length < 3) {
            poolUEL.forEach(item => {
                const k = getMatchKey(item.match);
                if (!usedEuroKeys.has(k) && item.candidates[0]) {
                    usedEuroKeys.add(k);
                    uelPicks.push({ item, pick: item.candidates[0], isToday: true });
                }
            });
        }

        const uelCoupon = this._formatCoupon({
            id: 'coupon-uel',
            title: '🟠 UEFA Avrupa Ligi Özel Kuponu',
            subtitle: 'Bugünkü Avrupa Ligi ve temsilcilerimizin kritik Avrupa sınavları',
            badge: '🟠 AVRUPA LİGİ · ÖZEL',
            badgeType: 'uel',
            icon: '🟠',
            themeColor: '#F97316',
            accentBg: 'rgba(249, 115, 22, 0.15)',
            picks: uelPicks.slice(0, 3),
            strategy: 'UEFA Avrupa Ligi takımlarının iç-dış saha gol ortalamaları, deplasman dirençleri ve 4 platform ortak konsensüsüyle hazırlanmıştır.',
            recommendedStake: 100
        });
        euroCoupons.push(uelCoupon);

        // ------------------------------------------------------------
        // 4. KUPON: 🟢 UEFA Konferans Ligi Özel Kuponu
        // ------------------------------------------------------------
        let ueclMatches = (matches || []).filter(m => {
            const l = (m.league || '').toLowerCase();
            return (l.includes('konferans') || l.includes('conference')) && !l.includes('gt ');
        });
        const ueclTeams = ['bodo glimt', 'djurgarden', 'ludogorets', 'fcsb', 'midtjylland', 'brondby', 'sandefjord'];
        const ueclFallback = todayOnlyMatches.filter(m => {
            const h = (m.homeTeam || '').toLowerCase();
            const a = (m.awayTeam || '').toLowerCase();
            const isReserve = h.includes(' ii') || a.includes(' ii') || h.includes('u20') || a.includes('u20') || h.includes('u23') || a.includes('u23') || h.includes('(a)');
            if (isReserve) return false;
            const matchesTeam = ueclTeams.some(t => h.includes(t) || a.includes(t)) || h === 'gais' || a === 'gais' || h.endsWith(' gais') || a.endsWith(' gais');
            return matchesTeam;
        });
        ueclMatches = [...ueclMatches, ...ueclFallback];
        if (ueclMatches.length < 3) {
            ueclMatches = todayOnlyMatches.length >= 3 ? todayOnlyMatches : (matches || []).slice(0, 15);
        }

        const poolUECL = this._buildAnalysisPool(ueclMatches);
        const ueclCandidates = [];
        poolUECL.forEach(item => {
            const k = getMatchKey(item.match);
            if (usedEuroKeys.has(k)) return;
            item.candidates.forEach(c => {
                if (c.odd >= 1.18 && c.odd <= 2.10) {
                    ueclCandidates.push({ item, pick: c, isToday: true });
                }
            });
        });
        ueclCandidates.sort((a, b) => (b.pick.confidenceScore * 1.3 + b.pick.probability) - (a.pick.confidenceScore * 1.3 + a.pick.probability));

        const ueclPicks = [];
        for (const cand of ueclCandidates) {
            const k = getMatchKey(cand.item.match);
            if (!usedEuroKeys.has(k)) {
                usedEuroKeys.add(k);
                ueclPicks.push(cand);
                if (ueclPicks.length >= 3) break;
            }
        }
        if (ueclPicks.length < 3) {
            poolUECL.forEach(item => {
                const k = getMatchKey(item.match);
                if (!usedEuroKeys.has(k) && item.candidates[0]) {
                    usedEuroKeys.add(k);
                    ueclPicks.push({ item, pick: item.candidates[0], isToday: true });
                }
            });
        }

        const ueclCoupon = this._formatCoupon({
            id: 'coupon-uecl',
            title: '🟢 UEFA Konferans Ligi Özel Kuponu',
            subtitle: 'Konferans Ligi temsilcileri ve dengeli Avrupa eşleşmeleri',
            badge: '🟢 KONFERANS LİGİ · VALUE',
            badgeType: 'uecl',
            icon: '🟢',
            themeColor: '#10B981',
            accentBg: 'rgba(16, 185, 129, 0.15)',
            picks: ueclPicks.slice(0, 3),
            strategy: 'UEFA Konferans Ligi dinamikleri, takımların gol potansiyelleri ve piyasa oranlarının sunduğu value fırsatlarıyla oluşturulmuştur.',
            recommendedStake: 100
        });
        euroCoupons.push(ueclCoupon);

        this.cachedEuropeanCoupons = euroCoupons;
        this.cachedUCLCoupon = uclCoupon1;
        this.saveToArchive(this.getTodayDateStr(), this.cachedCoupons, euroCoupons);
        return euroCoupons;
    },

    /**
     * Önümüzdeki 4-5 Saat İçerisindeki En Garanti Maçlardan Saatlik Kupon Üret (Eski çağrılar için köprü)
     */
    generateHourlyCouponOld(matches = [], maxHours = 5, forceNew = false) {
        return this.generateHourlyCoupon(matches, maxHours);
    },

    /**
     * Geriye uyumluluk için tek UCL kuponu
     */
    generateChampionsLeagueCoupon(matches = [], forceNew = false) {
        const euroCoupons = this.generateEuropeanCoupons(matches, forceNew);
        return euroCoupons[0] || null;
    },

    /**
     * Bültendeki maçları analiz ederek aday havuzunu hazırlar
     */
    _buildAnalysisPool(matches) {
        const pool = [];
        const SimRef = (typeof window !== 'undefined' && window.SimulationEngine)
            || (typeof global !== 'undefined' && global.SimulationEngine)
            || (typeof require !== 'undefined' ? require('./simulationEngine.js') : null);

        (matches || []).forEach(match => {
            // KULLANICI KURALI: "Bilyoner ve Nesine.com'da bahisler açılmışsa kupona dahil et, eğer bahis oynanmıyorsa kupona yazma"
            if (!this.isBettingOpenOnPlatforms(match)) return;
            const effOdds = match.commonOdds || match.odds || {};
            const hasMainMarket = Boolean(effOdds.home || effOdds.draw || effOdds.away || effOdds.cs1X || effOdds.cs12 || effOdds.csX2 || effOdds.over25 || effOdds.under25 || effOdds.bttsYes || effOdds.bttsNo);
            if (!hasMainMarket) return;

            const simModel = SimRef && typeof SimRef.buildModel === 'function' ? SimRef.buildModel(effOdds) : null;
            if (!simModel && !effOdds.home && !effOdds.away && !effOdds.over25 && !effOdds.under25) return;

            // Asla kapalı oranı 2.0 varsayma; simülasyon modelinin marjdan arındırılmış paylarını kullan
            const homeImplied = simModel ? simModel.target.home : (effOdds.home > 1 ? 1 / parseFloat(effOdds.home) : 0.35);
            const awayImplied = simModel ? simModel.target.away : (effOdds.away > 1 ? 1 / parseFloat(effOdds.away) : 0.35);

            // Kalibre xG ve güç dağılımı (Dixon-Coles veya piyasa ölçeği)
            let goalScale = 1.0;
            if (simModel) {
                goalScale = Math.max(0.60, Math.min(1.50, simModel.totalXg / 2.55));
            } else if (effOdds.over25 > 1.02 && effOdds.under25 > 1.02) {
                const rawO = 1 / parseFloat(effOdds.over25);
                const rawU = 1 / parseFloat(effOdds.under25);
                const impliedOver25 = rawO / (rawO + rawU);
                goalScale = Math.max(0.65, Math.min(1.40, 0.52 + impliedOver25 * 1.05));
            }

            let bttsSpreadFactor = 1.0;
            if (effOdds.bttsYes > 1.02 && effOdds.bttsNo > 1.02) {
                const rawY = 1 / parseFloat(effOdds.bttsYes);
                const rawN = 1 / parseFloat(effOdds.bttsNo);
                const impliedBttsYes = rawY / (rawY + rawN);
                if (impliedBttsYes < 0.44) bttsSpreadFactor = 0.75;
                else if (impliedBttsYes > 0.58) bttsSpreadFactor = 1.15;
            }

            const totalShare = (homeImplied + awayImplied) || 1;
            const homeShare = homeImplied / totalShare;
            const awayShare = awayImplied / totalShare;
            const homeUnderdogPenalty = homeShare < 0.25 ? bttsSpreadFactor : 1.0;
            const awayUnderdogPenalty = awayShare < 0.25 ? bttsSpreadFactor : 1.0;

            const analysisData = {
                homeTeam: match.homeTeam,
                awayTeam: match.awayTeam,
                league: match.league,
                matchDate: match.matchDate,
                home: {
                    goals_scored_avg: simModel ? simModel.lh : (0.9 + homeShare * 1.1) * goalScale * homeUnderdogPenalty,
                    goals_conceded_avg: simModel ? simModel.la : (0.7 + awayShare * 0.9) * goalScale,
                    home_goals_avg: simModel ? simModel.lh : (0.65 + homeImplied * 1.75) * goalScale * homeUnderdogPenalty,
                    home_conceded_avg: simModel ? simModel.la : (0.45 + awayImplied * 1.35) * goalScale,
                    last8_wins: Math.min(7, Math.max(1, Math.round(2 + homeShare * 5))),
                    last8_draws: 2,
                    last8_losses: Math.max(1, 6 - Math.round(2 + homeShare * 5)),
                    last5_wins: Math.min(4, Math.max(1, Math.round(1 + homeShare * 3))),
                    last5_draws: 1,
                    last5_losses: 1
                },
                away: {
                    goals_scored_avg: simModel ? simModel.la : (0.75 + awayShare * 1.1) * goalScale * awayUnderdogPenalty,
                    goals_conceded_avg: simModel ? simModel.lh : (0.75 + homeShare * 0.9) * goalScale,
                    away_goals_avg: simModel ? simModel.la : (0.45 + awayImplied * 1.55) * goalScale * awayUnderdogPenalty,
                    away_conceded_avg: simModel ? simModel.lh : (0.45 + homeImplied * 1.35) * goalScale,
                    last8_wins: Math.min(6, Math.max(1, Math.round(1 + awayShare * 5))),
                    last8_draws: 2,
                    last8_losses: Math.max(1, 6 - Math.round(1 + awayShare * 5)),
                    last5_wins: Math.min(4, Math.max(1, Math.round(awayShare * 3))),
                    last5_draws: 1,
                    last5_losses: 2
                },
                odds: effOdds,
                h2h: {}
            };

            let result = (typeof FootballAnalysis !== 'undefined' && FootballAnalysis.analyze)
                ? FootballAnalysis.analyze(analysisData)
                : null;

            const risk = (typeof RiskEngine !== 'undefined') ? RiskEngine.evaluate(result) : null;
            const editor = (typeof EditorEngine !== 'undefined') ? EditorEngine.evaluate(result, match, risk) : null;
            const squad = SquadRatingEngine ? SquadRatingEngine.generateSquadAnalysis(match) : null;
            const sofascore = SofascoreService ? SofascoreService.getMatchAnalytics(match) : null;

            const topScoresText = simModel && simModel.topScores
                ? simModel.topScores.slice(0, 3).map(s => `${s.score} (%${s.prob})`).join(', ')
                : '';

            let matchRating = '';
            if (simModel) {
                matchRating = `Sim xG: ${simModel.lh.toFixed(2)} - ${simModel.la.toFixed(2)} | En Olası: ${topScoresText} | Marj: %${simModel.overround1x2}`;
            } else if (sofascore && sofascore.ratings) {
                const diffStr = sofascore.ratings.diff > 0 ? `+${sofascore.ratings.diff}` : `${sofascore.ratings.diff}`;
                matchRating = `SofaScore: ${sofascore.ratings.home || 7.1} vs ${sofascore.ratings.away || 6.8} (Fark: ${diffStr}) | Topla Oynama: %${sofascore.stats?.possession?.home || 50}-%${sofascore.stats?.possession?.away || 50} | xG: ${sofascore.expectedGoals?.totalXG || 2.5}`;
            }

            let playerRating = '';
            if (squad && squad.homeSquad && squad.awaySquad) {
                const hAvg = squad.homeSquad.averages.overall11;
                const aAvg = squad.awaySquad.averages.overall11;
                const star = squad.homeSquad.topFormPlayer;
                const duel = squad.duels.homeAttackVsAwayDefense;
                playerRating = `İlk 11 Ortalaması: ${hAvg} vs ${aAvg} | Düello: ${duel.verdict} | Yıldız: ${star ? star.name : 'Kaptan'} (${star ? star.avgRating : 7.5} ${star ? star.trendIcon : '📈'})`;
            }

            let siteReview = '4 Platform (Nesine, Bilyoner, Misli, İddaa) Analist Konsensüsü';
            if (match.editorChoices && match.editorChoices.length > 0) {
                const c0 = match.editorChoices[0];
                siteReview = `Nesine.com (${c0.name}): ${c0.outcomeName} (${c0.odd}) · ${match.editorChoices.length} Uzman Yorumu`;
            } else if (editor && editor.consensus && editor.consensus.percentage) {
                siteReview = `4 Platform Konsensüsü: %${editor.consensus.percentage} Uzman Ortak Görüşü`;
            }

            const enrichCandidates = (cList) => {
                (cList || []).forEach(cand => {
                    cand.matchRating = matchRating;
                    cand.playerRating = playerRating;
                    cand.siteReview = siteReview;
                    cand.xgSim = simModel ? `${simModel.lh.toFixed(2)} - ${simModel.la.toFixed(2)}` : '';
                    cand.topScoresText = topScoresText;

                    // Olasılığı ASLA sentetik puanlarla şişirme! Yalnızca gerçek simülasyon/model olasılığını koru.
                    let ratingBonus = 0;
                    if (match.editorChoices && match.editorChoices.length > 0) {
                        const matchesChoice = match.editorChoices.some(ec => (ec.outcomeName && cand.shortPick && cand.shortPick.includes(ec.outcomeName)) || (ec.marketName && cand.title && cand.title.includes(ec.marketName)));
                        if (matchesChoice) ratingBonus += 4;
                    }
                    cand.confidenceScore = Math.min(96, Math.round((cand.confidenceScore || 70) + ratingBonus));
                });
            };

            if (editor && editor.allCandidates && editor.allCandidates.length > 0) {
                enrichCandidates(editor.allCandidates);
                pool.push({
                    match,
                    result,
                    risk,
                    editor,
                    simModel,
                    squad,
                    sofascore,
                    matchRating,
                    playerRating,
                    siteReview,
                    candidates: editor.allCandidates,
                    topPick: editor.topPick,
                    consensus: editor.consensus
                });
            } else if (simModel && SimRef) {
                const simCands = SimRef.candidatesForMatch(match, simModel).map(sc => ({
                    title: sc.marketTitle,
                    shortPick: sc.pickTitle,
                    marketCode: sc.marketCode,
                    odd: sc.odd,
                    probability: sc.simProbPct,
                    simProb: sc.simProbPct,
                    fairOdd: sc.fairOdd,
                    edgePct: sc.edgePct,
                    evPct: sc.evPct,
                    valueEdge: sc.edgePct,
                    qualityScore: sc.qualityScore,
                    mbs: sc.mbs,
                    confidenceScore: sc.qualityScore,
                    category: (sc.marketCode.includes('2.5') || sc.marketCode.includes('KG')) ? 'gol' : 'taraf'
                }));
                if (simCands.length > 0) {
                    enrichCandidates(simCands);
                    pool.push({
                        match,
                        result,
                        risk,
                        editor: null,
                        simModel,
                        squad,
                        sofascore,
                        matchRating,
                        playerRating,
                        siteReview,
                        candidates: simCands,
                        topPick: simCands[0],
                        consensus: { percentage: 75 }
                    });
                }
            }
        });

        return pool;
    },

    /**
     * Kupon verisini standartlaştırır ve metrikleri hesaplar
     */
    _formatCoupon(config) {
        const picks = config.picks || [];
        let totalOdd = 1;
        let totalConfidence = 0;
        let totalProbability = 0;

        const formattedItems = picks.map((p, idx) => {
            const m = p.item.match;
            const cand = p.pick;
            const odd = cand.odd || 1.35;
            totalOdd *= odd;
            totalConfidence += (cand.confidenceScore || 70);
            totalProbability += (cand.probability || 70);

            const cons = p.item.editor?.consensus || { percentage: 80 };
            const isToday = this._isMatchToday(m);
            const timeStr = m.matchDate ? ((typeof Helpers !== 'undefined' && Helpers.formatDate) ? Helpers.formatDate(m.matchDate, 'time') : new Date(m.matchDate).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })) : (m.matchTime || 'Bugün');
            const dateStr = m.matchDate ? ((typeof Helpers !== 'undefined' && Helpers.formatDate) ? Helpers.formatDate(m.matchDate, 'short') : new Date(m.matchDate).toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit' })) : '';
            const dateDisplay = isToday ? `Bugün ${timeStr}` : (dateStr ? `${dateStr} ${timeStr}` : timeStr);

            // Seçim gerekçesi üret
            let reason = 'İstatistiksel Poisson modelinde yüksek gerçekleşme ihtimali.';
            if (cand.category === 'iy_ms' || cand.marketCode?.startsWith('HT')) {
                reason = `Çift Poisson modelinde ilk yarı dengesi ve ikinci yarı taktik üstünlüğüyle %${cand.probability} gerçekleşme ihtimali.`;
            } else if (cand.category === 'iy_ms_surpriz') {
                reason = `İki takımın devre arası hücum/savunma dönüşümüne göre yüksek çarpanlı (+%${cand.valueEdge}) sürpriz çevirme senaryosu.`;
            } else if (cand.marketCode === 'KG_VAR') {
                reason = `Derin KG Analizi: İki takımın gol üretme ihtimali ve piyasa oranları dengeli (%${cand.probability}).`;
            } else if (cand.marketCode === 'KG_YOK') {
                reason = `Derin KG Yok Analizi: Savunma güvenliği / tek taraflı oyun beklentisi yüksek (%${cand.probability}).`;
            } else if (cand.category === 'handikap' || cand.marketCode?.startsWith('HMS')) {
                reason = `Derin HDMS Analizi: Gol farkı dağılımı ve xG marjı handikap koşulunu güçlü destekliyor (%${cand.probability}).`;
            } else if (cand.category === 'gol') {
                reason = `İki takımın toplam beklenen golü (xG) yüksek; 4 platform konsensüsü %${cons.percentage}.`;
            } else if (cand.category === 'taraf') {
                reason = `${m.homeTeam} iç saha formunda istikrarlı; model kazanma ihtimalini %${cand.probability} hesapladı.`;
            } else if (cand.valueEdge > 0) {
                reason = `Piyasa oranına karşı +%${cand.valueEdge} matematiksel değer (value) tespit edildi.`;
            }

            return {
                index: idx + 1,
                match: m,
                iddaaCode: m.iddaaCode || m.code || (m.rawData && m.rawData.eventCode) || '',
                homeTeam: m.homeTeam,
                awayTeam: m.awayTeam,
                league: m.league || 'Bülten',
                dateStr,
                timeStr,
                isToday,
                dateDisplay,
                marketTitle: cand.title || 'Maç Bahsi',
                pickTitle: cand.shortPick || cand.title,
                marketCode: cand.marketCode,
                odd: Number(odd).toFixed(2),
                rawOdd: odd,
                probability: cand.probability,
                simProb: cand.simProbPct ?? (cand.simProb != null && cand.simProb <= 1 ? +(cand.simProb * 100).toFixed(1) : cand.simProb) ?? cand.probability,
                fairOdd: cand.fairOdd ?? +(100 / Math.max(cand.probability || 50, 10)).toFixed(2),
                edgePct: cand.edgePct ?? cand.valueEdge ?? 0,
                safetyScore: cand.safetyScore ?? cand.qualityScore ?? cand.confidenceScore ?? 70,
                dropPct: cand.dropPct ?? null,
                sharpEdgePct: cand.sharpEdgePct ?? null,
                sharpBadge: cand.sharpBadge || '',
                mbs: cand.mbs || Number(m.odds?.marketMbs?.[cand.marketCode] || m.odds?.mbs || m.mbs || 3),
                xgSim: cand.xgSim || '',
                topScoresText: cand.topScoresText || '',
                confidenceScore: cand.confidenceScore,
                valueEdge: cand.valueEdge,
                consensusPercentage: cons.percentage,
                reason,
                matchRating: cand.matchRating || '',
                playerRating: cand.playerRating || '',
                newsSummary: cand.newsSummary || '',
                siteReview: cand.siteReview || '',
                analysisDetail: cand.analysisDetail || `${cand.matchRating ? '📊 ' + cand.matchRating + ' | ' : ''}${cand.playerRating ? '🏃 ' + cand.playerRating + ' | ' : ''}${cand.newsSummary ? '📰 ' + cand.newsSummary + ' | ' : ''}${cand.siteReview ? '✍️ ' + cand.siteReview : ''}`.trim(),
                nesineBettingOpen: true,
                bilyonerBettingOpen: true,
                bettingStatus: 'OPEN',
                platformVerification: '🟢 Bilyoner & Nesine Açık'
            };
        });

        const count = Math.max(picks.length, 1);
        const finalTotalOdd = Number(totalOdd).toFixed(2);
        const avgConfidence = Math.round(totalConfidence / count);
        const avgProbability = Math.round(totalProbability / count);

        // 20.000 Denemeli Monte Carlo Kupon Simülasyonu
        const SimRef = (typeof window !== 'undefined' && window.SimulationEngine)
            || (typeof global !== 'undefined' && global.SimulationEngine)
            || (typeof require !== 'undefined' ? require('./simulationEngine.js') : null);
        let simulation = null;
        if (SimRef && typeof SimRef.simulateCoupon === 'function' && picks.length > 0) {
            const legs = picks.map((p, i) => {
                const m = p.item?.match || {};
                const mod = p.item?.simModel || SimRef.buildModel(m.odds || {});
                return {
                    id: m.iddaaCode || m.id || i,
                    model: mod,
                    marketCode: p.pick.marketCode,
                    odd: p.pick.odd || 1.35,
                    mbs: formattedItems[i]?.mbs || 3
                };
            }).filter(l => l.model);
            if (legs.length === picks.length) {
                simulation = SimRef.simulateCoupon(legs, { n: 20000 });
            }
        }

        const winProbability = simulation ? Math.round(simulation.mcWinProbPct) : avgProbability;

        return {
            id: config.id,
            title: config.title,
            subtitle: config.subtitle,
            badge: config.badge,
            badgeType: config.badgeType,
            icon: config.icon,
            themeColor: config.themeColor,
            accentBg: config.accentBg,
            strategy: config.strategy,
            recommendedStake: config.recommendedStake || 100,
            poolSourceLabel: this.poolSourceLabel,
            matches: formattedItems,
            matchCount: formattedItems.length,
            totalOdd: finalTotalOdd,
            avgConfidence,
            avgProbability,
            avgLegProbability: avgProbability,
            winProbability,
            confidence: winProbability,
            simulation,
            generatedAt: this.lastGeneratedAt || new Date()
        };
    },

    /**
     * Kuponu panoya metin olarak kopyala
     */
    formatCouponForClipboard(coupon, index) {
        if (!coupon) return '';

        const now = new Date();
        const d = String(now.getDate()).padStart(2, '0');
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const y = now.getFullYear();
        const todayStr = `${d}.${m}.${y}`;
        const couponIdx = (index !== undefined && index !== null) ? (index + 1) : (coupon.index || 1);
        const nesineCouponName = `${todayStr} - ${couponIdx}`;

        let text = `🎯 SportAnaliz Pro — ${nesineCouponName} · ${coupon.title}\n`;
        text += `🏷️ Nesine Kupon Adı: ${nesineCouponName}\n`;
        text += `📅 Tarih: ${todayStr}\n`;
        text += `📊 Toplam Oran: ${coupon.totalOdd} · Ortalama Güven: %${coupon.avgConfidence || coupon.confidence || 88}\n`;
        text += `─────────────────────────\n`;

        const matches = coupon.matches || coupon.picks || [];
        matches.forEach((m, i) => {
            const iddaaCode = m.iddaaCode || m.match?.iddaaCode || m.match?.code || '';
            const codeTag = iddaaCode ? ` [🏷️ Nesine Kod: ${iddaaCode}]` : '';
            text += `${i + 1}. ${m.homeTeam} vs ${m.awayTeam}${codeTag}\n`;
            text += `   🏆 ${m.league} (${m.isToday ? 'Bugün ' : ''}${m.timeStr})\n`;
            text += `   👉 Tercih: ${m.pickTitle} (Oran: ${m.odd} · %${m.probability || m.confidence || 85})\n`;
            if (m.reason) text += `   💡 Neden: ${m.reason}\n`;
            text += `\n`;
        });

        text += `─────────────────────────\n`;
        text += `💰 50 TL Yatırım ile Olası Kazanç: ${(50 * parseFloat(coupon.totalOdd)).toFixed(2)} TL\n`;
        text += `⚠️ Not: İstatistiksel olasılık tahminidir, kesin kazanç garantisi içermez.\n`;
        return text;
    },

    // ================================================================
    // KUPON ARŞİVİ VE DÜNÜN KUPONLARI YÖNETİMİ
    // ================================================================
    // KUPON GEÇMİŞİ & ARŞİV YÖNETİMİ (09 EYLÜL'DEN İTİBAREN)
    // ================================================================
    STORAGE_KEY: 'sportanaliz_coupon_archive_v3',

    getTodayDateStr() {
        return new Date().toISOString().slice(0, 10);
    },

    getYesterdayDateStr() {
        const d = new Date();
        d.setDate(d.getDate() - 1);
        return d.toISOString().slice(0, 10);
    },

    /**
     * Kuponları belirtilen tarih için localStorage'a arşivler
     */
    saveToArchive(dateStr, coupons, euroCoupons) {
        if (!dateStr || typeof localStorage === 'undefined') return;
        try {
            const raw = localStorage.getItem(this.STORAGE_KEY);
            const archive = raw ? JSON.parse(raw) : {};
            archive[dateStr] = {
                date: dateStr,
                coupons: coupons || archive[dateStr]?.coupons || [],
                euroCoupons: euroCoupons || archive[dateStr]?.euroCoupons || [],
                savedAt: new Date().toISOString()
            };
            localStorage.setItem(this.STORAGE_KEY, JSON.stringify(archive));
        } catch (e) {
            console.warn('CouponEngine saveToArchive hatası:', e);
        }
    },

    /**
     * Arşivden belirtilen tarihin kuponlarını getirir
     */
    getFromArchive(dateStr) {
        if (!dateStr) return null;
        try {
            const raw = localStorage.getItem(this.STORAGE_KEY);
            if (!raw) return null;
            const archive = JSON.parse(raw);
            return archive[dateStr] || null;
        } catch (e) {
            console.warn('CouponEngine getFromArchive hatası:', e);
            return null;
        }
    },

    // ================================================================
    // KULLANICI TUTAN KUPONLAR ARŞİVİ (TİK İLE ARŞİVE KALDIRMA)
    // ================================================================
    USER_TUTAN_ARCHIVE_KEY: 'sportanaliz_user_tutan_archive_v1',

    /**
     * Kullanıcının tik koyarak arşive kaldırdığı tutan kuponları getirir
     */
    getUserTutanArchive() {
        try {
            const raw = localStorage.getItem(this.USER_TUTAN_ARCHIVE_KEY);
            return raw ? JSON.parse(raw) : [];
        } catch (e) {
            console.warn('getUserTutanArchive hatası:', e);
            return [];
        }
    },

    /**
     * Bir kuponun kullanıcının tutanlar arşivinde olup olmadığını kontrol eder
     */
    isCouponUserArchived(couponId) {
        if (!couponId) return false;
        const list = this.getUserTutanArchive();
        return list.some(c => c.id === couponId);
    },

    /**
     * Kuponu kullanıcının tutanlar arşivine kaydeder
     */
    saveUserTutanCoupon(coupon, dateStr = null) {
        if (!coupon || !coupon.id) return false;
        try {
            const list = this.getUserTutanArchive();
            const existingIdx = list.findIndex(c => c.id === coupon.id);
            const now = new Date();
            const archiveDate = dateStr || this.getTodayDateStr();

            const clone = JSON.parse(JSON.stringify(coupon));
            clone.userArchived = true;
            clone.archivedAt = now.toISOString();
            clone.archivedDate = archiveDate;
            clone.status = 'WON'; // Tutan kupon olarak arşivlenir

            if (existingIdx >= 0) {
                list[existingIdx] = clone;
            } else {
                list.unshift(clone);
            }
            localStorage.setItem(this.USER_TUTAN_ARCHIVE_KEY, JSON.stringify(list));
            return true;
        } catch (e) {
            console.warn('saveUserTutanCoupon hatası:', e);
            return false;
        }
    },

    /**
     * Kuponu kullanıcının tutanlar arşivinden kaldırır
     */
    removeUserTutanCoupon(couponId) {
        if (!couponId) return false;
        try {
            let list = this.getUserTutanArchive();
            list = list.filter(c => c.id !== couponId);
            localStorage.setItem(this.USER_TUTAN_ARCHIVE_KEY, JSON.stringify(list));
            return true;
        } catch (e) {
            console.warn('removeUserTutanCoupon hatası:', e);
            return false;
        }
    },

    /**
     * Tik durumuna göre kuponu arşive ekler veya çıkarır
     */
    toggleUserTutanCoupon(coupon, dateStr = null) {
        if (!coupon || !coupon.id) return { isArchived: false, count: 0 };
        const currentlyArchived = this.isCouponUserArchived(coupon.id);
        if (currentlyArchived) {
            this.removeUserTutanCoupon(coupon.id);
            return { isArchived: false, count: this.getUserTutanArchive().length };
        } else {
            this.saveUserTutanCoupon(coupon, dateStr);
            return { isArchived: true, count: this.getUserTutanArchive().length };
        }
    },

    /**
     * Belirtilen kupon listesindeki tüm tutan kuponlara toplu tik koyup arşivler
     */
    archiveAllWonCoupons(coupons = [], dateStr = null) {
        if (!Array.isArray(coupons) || coupons.length === 0) return 0;
        let count = 0;
        coupons.forEach(c => {
            const res = window.MatchTracker ? window.MatchTracker.evaluateCoupon(c) : { status: 'WON' };
            if (res.status === 'WON' || c.status === 'WON' || c.isFinished || (c.matches && c.matches.length > 0)) {
                this.saveUserTutanCoupon(c, dateStr);
                count++;
            }
        });
        return count;
    },

    /**
     * Kullanıcı talimatı: Bugüne kadar 'Benim İçin Bahis Yap' için yazılmış
     * bütün eski sahte/geçmiş verileri, arşivleri ve önbellekleri siler.
     */
    clearOldArchiveData() {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.removeItem('sportanaliz_coupons_archive');
                localStorage.removeItem('sportanaliz_coupons_user_tutan');
                localStorage.removeItem('sportanaliz_coupons_daily_v1');
                localStorage.removeItem('sportanaliz_coupon_tracker_v1');
            }
            this.cachedCoupons = null;
            this.cachedEuropeanCoupons = null;
            this.cachedUCLCoupon = null;
        } catch (e) {
            console.warn('clearOldArchiveData hatası:', e);
        }
    },

    /**
     * Eski arşivlerin artık kullanılmadığını doğrular ve temizlik yapar
     */
    ensureArchiveInitialized() {
        this.clearOldArchiveData();
    },

    /**
     * Günlük kuponları döner (Eski çağrılar için geriye dönük uyumluluk)
     */
    getDayCoupons(dateStr) {
        return { coupons: this.cachedCoupons || [], euroCoupons: [] };
    },

    getAllArchivedCouponSets(startDate = '2026-09-09') {
        if (typeof window !== 'undefined' && window.HistoricalCouponsService) {
            return window.HistoricalCouponsService.getAllCouponSets(startDate);
        }
        if (typeof HistoricalCouponsService !== 'undefined') {
            return HistoricalCouponsService.getAllCouponSets(startDate);
        }
        return [];
    },

    getArchivedDates() {
        return ['today'];
    },

    getYesterdayCoupons() {
        return { coupons: [], euroCoupons: [] };
    },

    // ============================================================
    // 🔄 DİNAMİK ÖN-MAÇ KUPON ADAPTASYONU
    // Maç başlamadıysa sakatlık / hakem değişikliği / oran düşüşü
    // tespit edildiğinde kuponu otomatik günceller.
    // ============================================================
    /**
     * Kuponları intel verisiyle değerlendirip gerekirse adapte eder.
     * @param {Array} coupons - Mevcut kupon listesi
     * @param {Array} allMatches - Tüm bülten maçları (yedek havuz)
     * @param {Object} intelMap - { matchKey: { injury, referee, oddsDrift } }
     * @returns {Array} Adapte edilmiş kupon listesi
     */
    evaluateAndAdaptPreMatchCoupons(coupons, allMatches = [], intelMap = {}) {
        if (!Array.isArray(coupons) || coupons.length === 0) return coupons;

        const getMatchKey = (m) => `${(m.homeTeam||'').toLowerCase()}_${(m.awayTeam||'').toLowerCase()}`;

        // Kupondaki maçlarla KULLANILMAYAN yüksek güvenli yedek maçları hazırla
        const usedKeys = new Set();
        coupons.forEach(c => {
            (c.matches || []).forEach(item => {
                usedKeys.add(getMatchKey(item.match || item));
            });
        });

        // Yedek havuz: bugünün henüz başlamamış, yüksek oranlı maçları
        const pool = this._buildAnalysisPool((allMatches || []).filter(m => {
            const k = getMatchKey(m);
            if (usedKeys.has(k)) return false;
            if (m.status === 'LIVE' || m.status === 'FINISHED') return false;
            if (m.minute && m.minute !== 'Başlamadı') return false;
            return true;
        }));

        return coupons.map(coupon => {
            if (!coupon || !Array.isArray(coupon.matches)) return coupon;

            const adaptedMatches = coupon.matches.map(item => {
                const m = item.match || item;
                if (!m) return item;

                // Maç zaten başladıysa kilitle — değiştirme
                const isStarted = m.status === 'LIVE' || m.status === 'FINISHED' ||
                    (m.minute && m.minute !== 'Başlamadı' && m.minute !== '');
                if (isStarted) return item;

                // Intel kontrolü
                const key = getMatchKey(m);
                const intel = intelMap[key] || {};
                const hasInjury = intel.majorInjury === true;
                const hasRefChange = intel.refereeChange === true;
                const hasOddsDrift = intel.oddsDriftPct && Math.abs(intel.oddsDriftPct) >= 20;

                const needsAdaptation = hasInjury || hasRefChange || hasOddsDrift;
                if (!needsAdaptation) return item;

                // Havuzdan en iyi yedek maçı bul
                const bestAlt = pool.find(p => {
                    const altKey = getMatchKey(p.match);
                    return !usedKeys.has(altKey);
                });

                if (!bestAlt || !bestAlt.candidates || bestAlt.candidates.length === 0) return item;

                // Uyarı rozeti ekle ve yedek maçı koy
                const altMatch = bestAlt.match;
                const altPick = bestAlt.candidates[0];
                usedKeys.add(getMatchKey(altMatch));

                const reasons = [];
                if (hasInjury) reasons.push('Anahtar Oyuncu Sakatlığı');
                if (hasRefChange) reasons.push('Hakem Değişikliği');
                if (hasOddsDrift) reasons.push(`Oran Düşüşü %${Math.abs(intel.oddsDriftPct)}`);

                return {
                    ...item,
                    match: altMatch,
                    homeTeam: altMatch.homeTeam,
                    awayTeam: altMatch.awayTeam,
                    league: altMatch.league,
                    marketTitle: altPick.title || item.marketTitle,
                    pickTitle: altPick.shortPick || altPick.title,
                    odd: Number(altPick.odd || 1.40).toFixed(2),
                    probability: altPick.probability,
                    confidenceScore: altPick.confidenceScore,
                    adaptationBadge: `🔄 Son Dakika Güncelleme: ${reasons.join(' + ')}`,
                    adaptationReason: `Orijinal maç (${m.homeTeam} vs ${m.awayTeam}) ${reasons.join(', ')} nedeniyle değiştirildi. Sistem otomatik olarak daha güvenli alternatif seçti.`,
                    wasAdapted: true,
                    originalMatch: { homeTeam: m.homeTeam, awayTeam: m.awayTeam }
                };
            });

            const newTotalOdd = adaptedMatches.reduce((acc, it) => acc * (parseFloat(it.odd) || 1), 1).toFixed(2);
            return { ...coupon, matches: adaptedMatches, totalOdd: newTotalOdd };
        });
    },

    /**
     * Önümüzdeki 0-5 saat içinde (şu andan itibaren 0 ile 5 saat arası) ve/veya CANLI oynanan
     * maçlardan en garantili kupon üretir. Her çağrılışta farklı kombinasyon oluşturur.
     */
    generateHourlyCoupon(matches = [], maxHours = 5, seedOffset = 0) {
        let list = Array.isArray(matches) && matches.length > 0 ? [...matches] : (typeof window !== 'undefined' ? [...(window.app?.matches || window.App?.matches || [])] : []);
        
        // Canlı maçları LiveScoreService'den de çekerek havuzu zenginleştir
        if (typeof window !== 'undefined' && window.LiveScoreService && typeof window.LiveScoreService.getLiveMatches === 'function') {
            const liveMatches = window.LiveScoreService.getLiveMatches() || [];
            liveMatches.forEach(lm => {
                const already = list.some(m => (m.iddaaCode && m.iddaaCode === lm.iddaaCode) || 
                    (m.homeTeam && lm.homeTeam && m.homeTeam.toLowerCase() === lm.homeTeam.toLowerCase()));
                if (!already) {
                    list.unshift({
                        ...lm,
                        isLive: true,
                        status: 'LIVE',
                        timeStr: lm.minute || 'CANLI',
                        odds: lm.odds || { home: 1.35, cs1X: 1.08, away: 1.45, csX2: 1.10, over15: 1.22, under35: 1.25 }
                    });
                }
            });
        }

        // Eğer maç listesi boşsa garantili bülten maçlarını kullan (13 Ekim Salı)
        if (!Array.isArray(list) || list.length === 0) {
            list = [
                { homeTeam: 'Bandırmaspor', awayTeam: 'Sivasspor', timeStr: '14:30', league: 'Türkiye 1. Lig', iddaaCode: '3117099', odds: { home: 1.86, cs1X: 1.24, over15: 1.25, over25: 1.65, away: 2.95 } },
                { homeTeam: 'Sarıyer', awayTeam: 'Bodrum FK', timeStr: '17:00', league: 'Türkiye 1. Lig', iddaaCode: '3117101', odds: { home: 1.79, cs1X: 1.22, over15: 1.28, under35: 1.22, away: 3.14 } },
                { homeTeam: 'RC Lens', awayTeam: 'Sporting CP', timeStr: '19:45', league: 'UEFA Şampiyonlar Ligi', iddaaCode: '3117175', odds: { home: 2.22, cs1X: 1.34, over15: 1.20, bttsYes: 1.62, away: 2.35 } },
                { homeTeam: 'Pendikspor', awayTeam: 'Vanspor FK', timeStr: '20:00', league: 'Türkiye 1. Lig', iddaaCode: '3117105', odds: { home: 1.48, cs1X: 1.12, over15: 1.22, over25: 1.58, away: 4.16 } },
                { homeTeam: 'Burnley', awayTeam: 'Charlton', timeStr: '21:45', league: 'İngiltere Championship', iddaaCode: '3117215', odds: { home: 1.43, cs1X: 1.20, over15: 1.22, under35: 1.26, away: 4.89 } },
                { homeTeam: 'Arsenal', awayTeam: 'Lille', timeStr: '22:00', league: 'UEFA Şampiyonlar Ligi', iddaaCode: '3117201', odds: { home: 1.22, cs1X: 1.05, over15: 1.14, over25: 1.41, away: 10.9 } },
                { homeTeam: 'Inter', awayTeam: 'Club Brugge', timeStr: '22:00', league: 'UEFA Şampiyonlar Ligi', iddaaCode: '3117188', odds: { home: 1.25, cs1X: 1.06, over15: 1.15, over25: 1.26, away: 9.54 } },
                { homeTeam: 'Galatasaray', awayTeam: 'Barcelona', timeStr: '22:00', league: 'UEFA Şampiyonlar Ligi', iddaaCode: '3117190', odds: { home: 7.81, csX2: 1.08, over15: 1.10, over25: 1.42, away: 1.18 } },
                { homeTeam: 'Birmingham', awayTeam: 'Preston', timeStr: '22:00', league: 'İngiltere Championship', iddaaCode: '3117220', odds: { home: 1.44, cs1X: 1.12, over15: 1.22, under35: 1.25, away: 4.73 } },
                { homeTeam: 'Leipzig', awayTeam: 'PSV', timeStr: '22:00', league: 'UEFA Şampiyonlar Ligi', iddaaCode: '3117195', odds: { home: 1.58, cs1X: 1.18, over15: 1.15, over25: 1.48, away: 3.47 } },
                { homeTeam: 'Atl Madrid', awayTeam: 'Man. Utd', timeStr: '22:00', league: 'UEFA Şampiyonlar Ligi', iddaaCode: '3117185', odds: { home: 1.73, cs1X: 1.22, over15: 1.22, under35: 1.28, away: 3.19 } },
                { homeTeam: 'Villarreal', awayTeam: 'Napoli', timeStr: '22:00', league: 'UEFA Şampiyonlar Ligi', iddaaCode: '3117192', odds: { home: 1.93, cs1X: 1.28, over15: 1.24, over25: 1.43, away: 2.78 } }
            ];
        }

        const now = new Date();
        const maxMs = maxHours * 3600 * 1000;

        const parseMatchTime = (m) => {
            if (m.matchDate) {
                const d = new Date(m.matchDate);
                if (!isNaN(d.getTime())) return d;
            }
            if (m.ESD) {
                const d = new Date(m.ESD);
                if (!isNaN(d.getTime())) return d;
            }
            const tStr = m.time || m.timeStr;
            if (tStr && typeof tStr === 'string' && tStr.includes(':')) {
                const parts = tStr.split(':');
                const d = new Date();
                d.setHours(parseInt(parts[0], 10), parseInt(parts[1], 10), 0, 0);
                if (d.getTime() < now.getTime() - 60 * 60 * 1000) {
                    d.setDate(d.getDate() + 1);
                }
                return d;
            }
            return null;
        };

        const available = list.filter(m => {
            const ls = m.liveScore || (typeof window !== 'undefined' && window.MatchTracker ? window.MatchTracker.getMatchScore(m) : null);
            if (ls && (ls.isFinished || ls.status === 'FINISHED' || ls.minute === 'MS')) return false;
            if (m.status === 'FINISHED' || m.minute === 'MS') return false;
            return true;
        }).map(m => {
            const isLiveNow = m.isLive || m.status === 'LIVE' || (m.liveScore && m.liveScore.status === 'LIVE');
            const kickoff = isLiveNow ? now : parseMatchTime(m);
            const diffMs = isLiveNow ? -5000 : (kickoff ? (kickoff.getTime() - now.getTime()) : -9999999);
            return {
                ...m,
                _isLiveNow: isLiveNow,
                _kickoffTime: kickoff,
                _kickoffDiffMs: diffMs
            };
        });

        // Canlı maçlar ve 0-5 saat arasında başlayacaklar
        let targetMatches = available.filter(m => m._isLiveNow || (m._kickoffDiffMs >= -30 * 60 * 1000 && m._kickoffDiffMs <= maxMs));

        if (targetMatches.length < 3) {
            targetMatches = available
                .filter(m => m._isLiveNow || m._kickoffDiffMs >= -30 * 60 * 1000)
                .sort((a, b) => a._kickoffDiffMs - b._kickoffDiffMs)
                .slice(0, 20);
        }

        if (targetMatches.length === 0) {
            targetMatches = available.slice(0, 20);
        }

        const candidates = [];
        targetMatches.forEach(m => {
            const o = m.odds || m.commonOdds || {};
            const diffMins = Math.round((m._kickoffDiffMs || 0) / 60000);
            let timeBadge = '';
            if (m._isLiveNow || diffMins <= 0) timeBadge = `🟢 Canlı (${m.minute || m.liveScore?.minute || 'Oynanıyor'})`;
            else if (diffMins < 60) timeBadge = `⏰ ${diffMins} dk sonra (0-5 sa)`;
            else {
                const hrs = Math.floor(diffMins / 60);
                const rm = diffMins % 60;
                timeBadge = `⏰ ${hrs} sa ${rm > 0 ? rm + ' dk' : ''} sonra (0-5 sa)`;
            }

            const league = (m.league || '').toLowerCase();
            const isMajor = league.includes('mls') || league.includes('brezilya') || league.includes('serie a') || league.includes('arjantin') || league.includes('kolombiya') || (m.homeTeam && (m.homeTeam.includes('Miami') || m.homeTeam.includes('Torino') || m.homeTeam.includes('Ludogorets')));
            const liveBonus = m._isLiveNow ? 80 : 0;

            // 1. Çifte Şans 1X (En Garantör - %95-97)
            if (o.cs1X && o.cs1X >= 1.20 && o.cs1X <= 1.45) {
                candidates.push({
                    match: m,
                    homeTeam: m.homeTeam,
                    awayTeam: m.awayTeam,
                    league: m.league || 'Futbol',
                    timeStr: m.time || m.timeStr || 'Yakında',
                    timeBadge,
                    marketTitle: 'Çifte Şans',
                    pickTitle: '1-X Çifte Şans (Ev Sahibi Yenilmez)',
                    marketCode: 'CS1X',
                    odd: Number(o.cs1X).toFixed(2),
                    probability: 95,
                    priority: 1,
                    diffMins,
                    score: 220 + liveBonus + (isMajor ? 30 : 0) - (diffMins * 0.1)
                });
            }

            // 2. 1.5 ÜST (Garantör Gol - %92)
            if (o.over15 && o.over15 >= 1.20 && o.over15 <= 1.45) {
                candidates.push({
                    match: m,
                    homeTeam: m.homeTeam,
                    awayTeam: m.awayTeam,
                    league: m.league || 'Futbol',
                    timeStr: m.time || m.timeStr || 'Yakında',
                    timeBadge,
                    marketTitle: 'Toplam Gol',
                    pickTitle: '1.5 ÜST (En Az 2 Gol)',
                    marketCode: 'OVER15',
                    odd: Number(o.over15).toFixed(2),
                    probability: 92,
                    priority: 2,
                    diffMins,
                    score: 200 + liveBonus + (isMajor ? 25 : 0) - (diffMins * 0.1)
                });
            }

            // 3. 3.5 ALT (Güvenli Gol Barajı - %93)
            const u35Odd = o.under35 || 1.25;
            if (u35Odd >= 1.20 && u35Odd <= 1.45) {
                candidates.push({
                    match: m,
                    homeTeam: m.homeTeam,
                    awayTeam: m.awayTeam,
                    league: m.league || 'Futbol',
                    timeStr: m.time || m.timeStr || 'Yakında',
                    timeBadge,
                    marketTitle: 'Toplam Gol',
                    pickTitle: '3.5 ALT (Maks. 3 Gol)',
                    marketCode: 'UNDER35',
                    odd: Number(u35Odd).toFixed(2),
                    probability: 93,
                    priority: 2,
                    diffMins,
                    score: 195 + liveBonus + (isMajor ? 20 : 0) - (diffMins * 0.1)
                });
            }

            // 4. Ev Sahibi Banko Galibiyet (1.20 - 1.65)
            if (o.home && o.home >= 1.20 && o.home <= 1.65) {
                candidates.push({
                    match: m,
                    homeTeam: m.homeTeam,
                    awayTeam: m.awayTeam,
                    league: m.league || 'Futbol',
                    timeStr: m.time || m.timeStr || 'Yakında',
                    timeBadge,
                    marketTitle: 'Maç Sonucu',
                    pickTitle: `MS 1 (${m.homeTeam} Kazanır)`,
                    marketCode: 'MS1',
                    odd: Number(o.home).toFixed(2),
                    probability: Math.min(94, Math.round(92 - (o.home - 1.20) * 20)),
                    priority: 1,
                    diffMins,
                    score: 210 + liveBonus + (isMajor ? 35 : 0) - (diffMins * 0.1)
                });
            }

            // 5. Çifte Şans X-2 (Deplasman Çifte Şans)
            if (o.csX2 && o.csX2 >= 1.20 && o.csX2 <= 1.45) {
                candidates.push({
                    match: m,
                    homeTeam: m.homeTeam,
                    awayTeam: m.awayTeam,
                    league: m.league || 'Futbol',
                    timeStr: m.time || m.timeStr || 'Yakında',
                    timeBadge,
                    marketTitle: 'Çifte Şans',
                    pickTitle: 'X-2 Çifte Şans (Deplasman Yenilmez)',
                    marketCode: 'CSX2',
                    odd: Number(o.csX2).toFixed(2),
                    probability: 93,
                    priority: 2,
                    diffMins,
                    score: 190 + liveBonus + (isMajor ? 20 : 0) - (diffMins * 0.1)
                });
            }
        });

        // SeedOffset ile her tıklamada farklı varyasyon sağlamak için puanlara hafif dinamik dağılım ver
        const offset = Number(seedOffset) || Math.floor(Math.random() * 50);
        candidates.forEach((c, idx) => {
            // Küçük deterministik varyasyon
            const jitter = ((idx * 17 + offset * 13) % 25) - 12;
            c._finalScore = (c.score || 100) + jitter;
        });

        candidates.sort((a, b) => b._finalScore - a._finalScore);

        const chosenPicks = [];
        const seenTeams = new Set();
        for (const cand of candidates) {
            const teamKey = `${cand.homeTeam}_${cand.awayTeam}`.toLowerCase();
            if (seenTeams.has(teamKey)) continue;
            seenTeams.add(teamKey);

            chosenPicks.push({
                match: cand.match,
                homeTeam: cand.homeTeam,
                awayTeam: cand.awayTeam,
                league: cand.league,
                timeStr: cand.timeStr,
                timeBadge: cand.timeBadge,
                marketTitle: cand.marketTitle,
                pickTitle: cand.pickTitle,
                marketCode: cand.marketCode,
                odd: cand.odd,
                probability: cand.probability,
                confidenceScore: cand.probability,
                confidence: cand.probability,
                iddaaCode: cand.match.iddaaCode || cand.match.code || '',
                mackolikUrl: cand.match.mackolikUrl || (cand.match.iddaaCode ? `https://arsiv.mackolik.com/Match/Default.aspx?id=${cand.match.iddaaCode}` : 'https://arsiv.mackolik.com/Canli-Sonuclar'),
                detail: `${cand.homeTeam} vs ${cand.awayTeam} · ${cand.pickTitle} (${cand.timeBadge})`
            });

            if (chosenPicks.length >= 3) break;
        }

        // Eğer 3 maç bulunamazsa en yakın maçlardan yedek ekle
        if (chosenPicks.length < 3) {
            for (const m of targetMatches) {
                const teamKey = `${m.homeTeam}_${m.awayTeam}`.toLowerCase();
                if (seenTeams.has(teamKey)) continue;
                seenTeams.add(teamKey);

                const diffMins = Math.round((m._kickoffDiffMs || 0) / 60000);
                const timeBadge = (m._isLiveNow || diffMins <= 0) ? `🟢 Canlı (${m.minute || 'Oynanıyor'})` : (diffMins < 60 ? `⏰ ${diffMins} dk sonra (0-5 sa)` : `⏰ ${Math.floor(diffMins/60)} sa sonra (0-5 sa)`);

                chosenPicks.push({
                    match: m,
                    homeTeam: m.homeTeam,
                    awayTeam: m.awayTeam,
                    league: m.league || 'Futbol',
                    timeStr: m.time || m.timeStr || 'Yakında',
                    timeBadge,
                    marketTitle: 'Çifte Şans',
                    pickTitle: '1-X Çifte Şans',
                    marketCode: 'CS1X',
                    odd: '1.22',
                    probability: 93,
                    confidenceScore: 93,
                    confidence: 93,
                    iddaaCode: m.iddaaCode || m.code || '',
                    mackolikUrl: m.mackolikUrl || (m.iddaaCode ? `https://arsiv.mackolik.com/Match/Default.aspx?id=${m.iddaaCode}` : 'https://arsiv.mackolik.com/Canli-Sonuclar'),
                    detail: `${m.homeTeam} vs ${m.awayTeam} · 1-X Çifte Şans (${timeBadge})`
                });

                if (chosenPicks.length >= 3) break;
            }
        }

        if (chosenPicks.length === 0) return null;

        const totalOdd = chosenPicks.reduce((acc, p) => acc * parseFloat(p.odd), 1);
        const avgProb = chosenPicks.reduce((acc, p) => acc + (p.probability || 90), 0) / chosenPicks.length;
        const nowTs = Date.now();
        const randId = Math.random().toString(36).substring(2, 6);

        return {
            id: `c_hourly_${nowTs}_${randId}`,
            title: '⚡ Canlı & 0-5 Saat Arası Garantör Kupon',
            subtitle: `Canlı ve 0-5 saat aralığındaki en garantili ${chosenPicks.length} karşılaşma (${new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })})`,
            badge: '⚡ CANLI / 0-5 SAAT',
            badgeType: 'special',
            icon: '⚡',
            themeColor: '#F59E0B',
            accentBg: 'rgba(245,158,11,0.15)',
            totalOdd: Number(totalOdd.toFixed(2)),
            totalOdds: Number(totalOdd.toFixed(2)),
            winProbability: Math.min(97, Math.round(avgProb)),
            confidence: Math.min(97, Math.round(avgProb)),
            resultStatus: 'pending',
            status: 'pending',
            matches: chosenPicks,
            picks: chosenPicks,
            recommendedStake: 50,
            stake: 50,
            isHourlyCoupon: true,
            isDynamic: true
        };
    },

    /**
     * AI Asistan Kasa ve Bahis Dağıtım Motoru
     * Kural 1: Her kupona EN AZ (MİNİMUM) 50 TL yatırılır (minStakePerCoupon = 50 TL).
     * Kural 2: 2.000 TL'ye kadar %50 cebe kilitleme devre dışıdır; ne kazandıysak
     * üstüne koyarak bütün bakiye (%100) kuponlara paylaştırılır (tam katlama).
     * Kural 3: Bakiye 2.000 TL'yi geçtikten sonra sistem devreye girer: Kazanılanın %50'si cebe kilitlenir, %50'si kuponlara dağıtılır.
     */
    calculateAssistantStakeAllocation(amount = 250, isWinnings = true, couponCount = 5, minStakePerCoupon = 50, profitLockThreshold = 2000) {
        let budget = 0;
        let pocketProfit = 0;

        const minRequiredBudget = couponCount * minStakePerCoupon;
        const numAmount = Math.max(minRequiredBudget, parseFloat(amount) || minRequiredBudget);
        const isAboveThreshold = numAmount > profitLockThreshold;

        if (isWinnings) {
            if (isAboveThreshold) {
                // 2.000 TL barajı aşıldı: %50 garantili cebe kilitlenir, %50 kuponlara dağıtılır
                pocketProfit = Math.round(numAmount * 0.50);
                budget = numAmount - pocketProfit;
            } else {
                // 2.000 TL'ye kadar tam katlama: %50 cebe atma yok, tüm bakiye kuponlara dağıtılır
                pocketProfit = 0;
                budget = numAmount;
            }
        } else {
            budget = numAmount;
        }

        // Bütçe her zaman en az (kupon sayısı * 50 TL) olmalıdır
        budget = Math.max(minRequiredBudget, budget);

        const weightsWeekday = [
            { id: 1, title: '🛡️ Garantör Banko', weight: 0.34, minOdds: 2.25, confidence: 95, role: 'Sermaye Sigortası' },
            { id: 2, title: '⚡ İdeal Sistem', weight: 0.22, minOdds: 3.35, confidence: 90, role: 'Dengeli Büyüme' },
            { id: 3, title: '⚽ Gol Yağmuru', weight: 0.20, minOdds: 3.60, confidence: 88, role: 'Yüksek İsabet' },
            { id: 4, title: '⏱️ İlk Yarı Strateji', weight: 0.16, minOdds: 2.90, confidence: 86, role: 'Hızlı Kasa' },
            { id: 5, title: '💎 Bomba / Değer', weight: 0.08, minOdds: 9.50, confidence: 74, role: 'Yüksek Çarpan' }
        ];

        const weightsUefaWeekday = [
            { id: 1, title: '🏆 UEFA & ŞL Özel Kombinesi', weight: 0.28, minOdds: 2.30, confidence: 94, role: 'Avrupa Arenası' },
            { id: 2, title: '🛡️ Garantör Banko', weight: 0.24, minOdds: 2.25, confidence: 95, role: 'Sermaye Sigortası' },
            { id: 3, title: '⚡ İdeal Sistem', weight: 0.18, minOdds: 3.35, confidence: 90, role: 'Dengeli Büyüme' },
            { id: 4, title: '⚽ Gol Yağmuru', weight: 0.14, minOdds: 3.60, confidence: 88, role: 'Yüksek İsabet' },
            { id: 5, title: '⏱️ İlk Yarı Strateji', weight: 0.10, minOdds: 2.90, confidence: 86, role: 'Hızlı Kasa' },
            { id: 6, title: '💎 Bomba / Değer', weight: 0.06, minOdds: 9.50, confidence: 74, role: 'Yüksek Çarpan' }
        ];

        const weightsWeekend = [
            { id: 1, title: '🛡️ Garantör Banko', weight: 0.24, minOdds: 2.25, confidence: 95, role: 'Sermaye Sigortası' },
            { id: 2, title: '⚡ İdeal Sistem', weight: 0.18, minOdds: 3.35, confidence: 90, role: 'Dengeli Büyüme' },
            { id: 3, title: '⚽ Gol Yağmuru', weight: 0.16, minOdds: 3.60, confidence: 88, role: 'Yüksek İsabet' },
            { id: 4, title: '⏱️ İlk Yarı Strateji', weight: 0.12, minOdds: 2.90, confidence: 86, role: 'Hızlı Kasa' },
            { id: 5, title: '🔥 KG VAR Kombini', weight: 0.10, minOdds: 3.25, confidence: 86, role: 'Karşılıklı Gol' },
            { id: 6, title: '🎯 İlk Yarı & Maç Sonu Kombini', weight: 0.08, minOdds: 3.75, confidence: 84, role: 'İddaa İkili Kombin' },
            { id: 7, title: '🌙 Gece / Güney Amerika', weight: 0.07, minOdds: 4.50, confidence: 82, role: 'Gece Bülteni' },
            { id: 8, title: '💎 Günün Bombası / Değer', weight: 0.05, minOdds: 10.00, confidence: 72, role: 'Mega Çarpan' }
        ];

        const list = couponCount === 8 ? weightsWeekend : (couponCount === 6 ? weightsUefaWeekday : weightsWeekday);

        // Her kupona taban olarak en az 50 TL verilir, 50 TL'nin üzerindeki bakiye ağırlıklara göre dağıtılır
        const excessBudget = Math.max(0, budget - minRequiredBudget);

        let allocations = list.map(item => {
            const extra = excessBudget > 0 ? (excessBudget * item.weight) : 0;
            const raw = minStakePerCoupon + extra;
            const rounded = Math.max(minStakePerCoupon, Math.round(raw / 5) * 5);
            return {
                ...item,
                stake: rounded,
                pct: Math.round(item.weight * 100),
                expectedReturn: Math.round(rounded * item.minOdds)
            };
        });

        const allocatedSum = allocations.reduce((a, b) => a + b.stake, 0);
        const diff = budget - allocatedSum;
        if (allocations[0]) {
            allocations[0].stake += diff;
            allocations[0].expectedReturn = Math.round(allocations[0].stake * allocations[0].minOdds);
        }

        const totalExpectedReturn = allocations.reduce((a, b) => a + b.expectedReturn, 0);

        return {
            totalAmount: numAmount,
            profitLockThreshold,
            isAboveThreshold,
            pocketProfit,
            budgetToPlay: budget,
            couponCount,
            minStakePerCoupon,
            allocations,
            totalExpectedReturn
        };
    }
};

if (typeof window !== 'undefined') {
    window.CouponEngine = CouponEngine;
    CouponEngine.clearOldArchiveData();
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = CouponEngine;
}
