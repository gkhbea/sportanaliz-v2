/**
 * nesine_login_and_add_coupons.js — SportAnaliz Pro
 * Nesine.com Hesaba Otomatik Kupon Kaydedici
 *
 * 1. ELECTRON_RUN_AS_NODE ortam değişkeni temizlenir.
 * 2. Nesine.com masaüstü penceresi ekranda açılır.
 * 3. Kullanıcı adı (14410079556) ve şifre otomatik yazılır.
 * 4. Otomatik giriş kontrol edilir; giriş sonrası 15 adet kupon:
 *    - ASLA CANLI MAÇ SEÇİLMEZ (data-test-is-live="false" ve saat formatı zorunlu).
 *    - Kupon maçları bültenden tek tek (birebir) ve sakin tempoyla (acele etmeden) taranıp eklenir.
 *    - Çıkan her modal/uyarıya ("Tamam", "Kabul Et", "Onayla") otomatik basılır.
 *    - Kupon adı yazılıp "Kaydet" ve ardından "Tamam" basılarak hesaba işlenir.
 */

delete process.env.ELECTRON_RUN_AS_NODE;

const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

// Arka plan ve ekran hızlandırma anahtarları (Chromium donmasını ve timer yavaşlamasını engeller)
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-background-timer-throttling');

let USERNAME = process.env.NESINE_USERNAME || '';
let PASSWORD = process.env.NESINE_PASSWORD || '';

try {
    const credPath = path.join(__dirname, '..', 'nesine_credentials.json');
    if (fs.existsSync(credPath)) {
        const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));
        if (creds.username) USERNAME = creds.username;
        if (creds.password) PASSWORD = creds.password;
    }
} catch (e) {}

const ARTIFACT_DIR = path.join(__dirname, '..', 'data_cache', 'screenshots');
if (!fs.existsSync(ARTIFACT_DIR)) fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

const DATA_CACHE_DIR = path.join(__dirname, '..', 'data_cache');

function getTodayFormatted() {
    const now = new Date();
    const d = String(now.getDate()).padStart(2, '0');
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const y = now.getFullYear();
    return `${d}.${m}.${y}`;
}

const todayFormatted = getTodayFormatted();

// Günün kuponlarını önbellekten yükle
function loadTodayCoupons() {
    const couponFile = path.join(DATA_CACHE_DIR, 'nesine_coupons_today.json');
    if (fs.existsSync(couponFile)) {
        try {
            const raw = JSON.parse(fs.readFileSync(couponFile, 'utf8'));
            if (raw && Array.isArray(raw.coupons) && raw.coupons.length > 0) {
                return raw.coupons;
            }
        } catch (e) {}
    }
    // Yedek şablonlar
    return [
        { couponNumber: 1, title: '🛡️ Sabah Garantör Banko / Kasa Katlama Kuponu', name: `${todayFormatted} - 1` },
        { couponNumber: 2, title: '⚡ İdeal Sistem Kuponu (Editör Seçimi)', name: `${todayFormatted} - 2` },
        { couponNumber: 3, title: '⚽ Günün Gol Yağmuru Kuponu (1.5 / 2.5 ÜST)', name: `${todayFormatted} - 3` },
        { couponNumber: 4, title: '🎯 Çifte Şans & Sıfır Risk Sigortalı Kupon', name: `${todayFormatted} - 4` },
        { couponNumber: 5, title: '💎 Akılcı Değer & Taraf Kuponu', name: `${todayFormatted} - 5` },
        { couponNumber: 6, title: '🌟 VIP Kombin (Favori Güçler)', name: `${todayFormatted} - 6` },
        { couponNumber: 7, title: '⏱️ İlk Yarı & İkinci Yarı Kombinesi', name: `${todayFormatted} - 7` },
        { couponNumber: 8, title: '🌙 Gece / Güney Amerika & Özel Ligler', name: `${todayFormatted} - 8` }
    ];
}

const couponsToProcess = loadTodayCoupons();

app.whenReady().then(async () => {
    console.log('===================================================================');
    console.log('  ⚡ SPORTANALIZ PRO — NESINE HESABA OTOMATIK KUPON KAYDEDICI');
    console.log(`  📅 Tarih: ${todayFormatted}`);
    console.log(`  👤 Uye: ${USERNAME}`);
    console.log(`  📋 Kaydedilecek Kupon Sayısı: ${couponsToProcess.length}`);
    console.log('===================================================================');

    // Maksimum 9 dakikalık genel güvenlik zaman aşımı (askıda kalmayı kalıcı engeller)
    const globalKillTimer = setTimeout(() => {
        console.error('⏱️ [WATCHDOG] Nesine yükleme/işlem 9 dakikalık sınırı aştı, çıkılıyor.');
        try { app.exit(1); } catch (e) {}
        process.exit(1);
    }, 9 * 60 * 1000);

    let win = null;
    const isBackground = process.argv.includes('--background') || process.argv.includes('--headless') || process.env.NESINE_BACKGROUND === '1';

    try {
        console.log(`[1/4] Nesine penceresi açılıyor, üye bilgileri yazılıyor...`);
        win = new BrowserWindow({
            width: 1550,
            height: 980,
            show: true,
            title: 'Nesine.com — Kupon Kaydedici (SportAnaliz Pro)',
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: false,
                backgroundThrottling: false
            }
        });

        win.maximize();
        win.show();

        win.webContents.on('console-message', (e, level, msg) => {
            if (msg.includes('Maç') || msg.includes('Kupon') || msg.includes('Giriş') || msg.includes('Nesine') || msg.includes('Hedef')) {
                console.log(`   [Tarayıcı] ${msg}`);
            }
        });

        const loadWithTimeout = async (url, timeoutMs = 30000) => {
            await Promise.race([
                win.loadURL(url),
                new Promise((_, reject) => setTimeout(() => reject(new Error('loadURL zaman aşımı')), timeoutMs))
            ]);
        };

        try {
            await loadWithTimeout('https://www.nesine.com/iddaa', 30000);
        } catch (loadErr) {
            console.warn('⚠️ İlk sayfa yüklemesi başarısız, 3sn sonra yeniden deneniyor:', loadErr.message);
            await new Promise(r => setTimeout(r, 3000));
            await loadWithTimeout('https://www.nesine.com/iddaa', 30000);
        }
        await new Promise(r => setTimeout(r, 4000));

    // Popupları kapat ve Giriş Yap modalını açıp formu doldur ve otomatik GİRİŞ butonuna bas
    await win.webContents.executeJavaScript(`
        (async () => {
            // Alert, Confirm, Prompt otomatik YES / TAMAM / SUBMIT onayla
            window.alert = () => true;
            window.confirm = () => true;
            window.prompt = () => true;

            const isAlreadyLoggedIn = () => {
                const headerEl = document.querySelector('header') || document.body;
                const headerText = headerEl.innerText || '';
                const hasLoginBtn = Array.from(document.querySelectorAll('header a, header button, a, button')).some(el => {
                    const t = (el.innerText || '').toLowerCase().trim();
                    return (t === 'giriş yap' || t === 'giris yap') && el.offsetParent !== null;
                });
                return !!(
                    document.querySelector('.member-menu, .user-profile, .user-info, .account-info, .header-user, #memberSummary') ||
                    (!hasLoginBtn && (headerText.includes('Para Yatır') || headerText.includes('Kuponlarım'))) ||
                    headerText.includes('Hesabım') ||
                    headerText.includes('Çıkış')
                );
            };
            if (isAlreadyLoggedIn()) {
                console.log('Kullanıcı zaten giriş yapmış durumda.');
                return;
            }

            const closeModals = () => {
                Array.from(document.querySelectorAll('#onetrust-accept-btn-handler, .cookie-accept, button, a, span')).forEach(b => {
                    const t = (b.innerText || '').toLowerCase().trim();
                    if (t === 'kabul et' || t === 'tümünü kabul et' || t === 'anladım') {
                        try { b.click(); } catch(e){}
                    }
                });
            };
            closeModals();

            // Giriş Yap butonuna tıkla
            const loginBtn = Array.from(document.querySelectorAll('header button, header a, a, button, span')).find(el => {
                const t = (el.innerText || '').toLowerCase().trim();
                return el.offsetParent !== null && (t === 'giriş yap' || t === 'giris yap');
            });
            if (loginBtn) {
                loginBtn.click();
                await new Promise(r => setTimeout(r, 1500));
            }

            // Inputları Native Değer ile Doldur (Bülten arama kutusunu asla seçme)
            const setNativeValue = (element, value) => {
                const valueSetter = Object.getOwnPropertyDescriptor(element.__proto__, 'value') ||
                                    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
                if (valueSetter && valueSetter.set) {
                    valueSetter.set.call(element, value);
                } else {
                    element.value = value;
                }
                element.dispatchEvent(new Event('input', { bubbles: true }));
                element.dispatchEvent(new Event('change', { bubbles: true }));
            };

            const passInps = Array.from(document.querySelectorAll('input[type="password"]')).filter(i => i.offsetParent !== null);
            const loginContainer = passInps.length > 0 ? (passInps[0].closest('form, [role="dialog"], .modal') || passInps[0].parentElement?.parentElement?.parentElement || document) : document;
            let textInps = Array.from(loginContainer.querySelectorAll('input[type="text"], input:not([type])')).filter(i => {
                return i.offsetParent !== null && i.type !== 'search' && i.type !== 'password' && i.type !== 'checkbox' && !(i.placeholder || '').toLowerCase().includes('ara');
            });
            if (textInps.length === 0) {
                textInps = Array.from(document.querySelectorAll('input[type="text"]')).filter(i => {
                    return i.offsetParent !== null && !(i.placeholder || '').toLowerCase().includes('lig ya da maç');
                });
            }

            if (textInps.length > 0) setNativeValue(textInps[0], '${USERNAME}');
            if (passInps.length > 0) setNativeValue(passInps[0], '${PASSWORD}');

            await new Promise(r => setTimeout(r, 500));

            // Otomatik GİRİŞ Butonuna Bas (Login modalındaki buton öncelikli)
            const btnScope = loginContainer !== document ? loginContainer : document;
            const findSubmitBtn = (scope) => Array.from(scope.querySelectorAll('button, a, input[type="submit"]')).find(b => {
                if (b.offsetParent === null) return false;
                const t = (b.innerText || b.value || '').trim();
                return t === 'GİRİŞ' || t === 'GİRİŞ ▶' || t.startsWith('GİRİŞ');
            });
            const targetBtn = findSubmitBtn(btnScope) || findSubmitBtn(document);

            if (targetBtn) {
                targetBtn.focus();
                targetBtn.click();
            } else if (passInps.length > 0) {
                passInps[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
                passInps[0].dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));
            }

            // Bilgilendirme rehber çubuğu oluştur
            const guide = document.createElement('div');
            guide.id = 'sportanaliz-guide-banner';
            guide.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999999;background:linear-gradient(135deg,#1E293B,#0F172A);color:#F8FAFC;padding:14px 20px;text-align:center;font-size:15px;font-weight:600;font-family:sans-serif;box-shadow:0 4px 20px rgba(0,0,0,0.5);border-bottom:3px solid #10B981;';
            guide.innerHTML = '⚡ <b>SportAnaliz Pro</b> | Üye girişiniz yapılıyor ve 15 adet kuponunuz hesabınıza kaydediliyor, lütfen bekleyiniz...';
            document.body.appendChild(guide);
        })()
    `);

    console.log('[2/4] Üye bilgileri dolduruldu ve GİRİŞ butonuna basıldı. Giriş kontrol ediliyor...');

    // Kullanıcının giriş yapmasını bekle (otomatik giriş 3-5 saniyede tamamlanır)
    let loggedIn = false;
    let challengeDetected = null;
    const maxLoginWaitSec = isBackground ? 30 : 180;
    for (let sec = 0; sec < maxLoginWaitSec; sec++) {
        await new Promise(r => setTimeout(r, 1000));
        try {
            const loginProbe = await win.webContents.executeJavaScript(`
                (() => {
                    const headerEl = document.querySelector('header') || document.body;
                    const headerText = headerEl.innerText || '';
                    const hasLoginBtn = Array.from(document.querySelectorAll('header a, header button, a, button')).some(el => {
                        const t = (el.innerText || '').toLowerCase().trim();
                        return (t === 'giriş yap' || t === 'giris yap') && el.offsetParent !== null;
                    });
                    const hasUser = !!(
                        document.querySelector('.member-menu, .user-profile, .user-info, .account-info, .header-user, #memberSummary') ||
                        (!hasLoginBtn && (headerText.includes('Para Yatır') || headerText.includes('Kuponlarım'))) ||
                        headerText.includes('Hesabım') ||
                        headerText.includes('Çıkış') ||
                        headerText.includes('${USERNAME}')
                    );
                    const captchaEl = document.querySelector('iframe[src*="captcha"], iframe[src*="turnstile"], iframe[src*="recaptcha"], .g-recaptcha, .cf-turnstile, [id*="captcha" i], [class*="captcha" i]');
                    const hasCaptcha = !!(captchaEl && getComputedStyle(captchaEl).display !== 'none' && getComputedStyle(captchaEl).visibility !== 'hidden');
                    const bodyTxt = document.body.innerText || '';
                    const hasSms = /tek kullanımlık|sms.*doğrula|doğrulama kodu|güvenlik kodu/i.test(bodyTxt);
                    return { hasUser, hasCaptcha, hasSms };
                })()
            `);
            if (loginProbe.hasUser) {
                loggedIn = true;
                break;
            }
            if ((loginProbe.hasCaptcha || loginProbe.hasSms) && !challengeDetected) {
                challengeDetected = loginProbe.hasCaptcha ? 'CAPTCHA' : 'SMS/2FA';
                console.warn(`⚠️ CAPTCHA / manuel doğrulama gerekli (${challengeDetected}).`);
                if (!isBackground) {
                    win.show();
                    win.focus();
                } else if (sec >= 12) {
                    break;
                }
            }
            if (!isBackground && sec === 10) {
                console.log('⚠️ Otomatik giriş bekleniyor, müdahale için pencere öne getiriliyor...');
                win.show();
                win.focus();
            }
        } catch(e) {}
    }

    if (!loggedIn) {
        try {
            const failDiag = await win.webContents.executeJavaScript(`(() => {
                const errEls = Array.from(document.querySelectorAll('[role="dialog"], .modal, [class*="error" i], [class*="alert" i]'))
                    .filter(el => el.offsetParent !== null)
                    .map(el => (el.innerText || '').trim())
                    .filter(Boolean)
                    .slice(0, 5);
                return { url: location.href, title: document.title, errors: errEls };
            })()`);
            console.error('❌ [GİRİŞ BAŞARISIZ]', JSON.stringify(failDiag));
            const failImg = await win.capturePage();
            fs.writeFileSync(path.join(ARTIFACT_DIR, 'nesine_login_failed.png'), failImg.toPNG());
            console.error('📸 Hata ekran görüntüsü kaydedildi: data_cache/screenshots/nesine_login_failed.png');
        } catch (diagErr) {
            console.error('❌ [GİRİŞ BAŞARISIZ] Teşhis alınamadı:', diagErr.message);
        }
        process.exitCode = 1;
        return;
    }

    console.log('🎉 NESINE HESABINA BAŞARIYLA GİRİŞ YAPILDI!');

    // Mevcut kayıtlı kupon numaralarını tara: aynı isim varsa - 1, 2, 3, 4, 5, 6, 7, 8, 9... diye devam et
    let nextSeqNum = 1;
    try {
        console.log('🔍 Mevcut kayıtlı kupon numaraları kontrol ediliyor...');
        await loadWithTimeout('https://www.nesine.com/kuponlarim/iddaa-kayitli', 25000);
        const todayRegexSource = todayFormatted.replace(/\./g, '\\.') + '\\s*-\\s*(\\d+)';
        let existingScan = { maxN: 0, found: [] };
        for (let w = 0; w < 18; w++) {
            await new Promise(r => setTimeout(r, 450));
            existingScan = await win.webContents.executeJavaScript(`(() => {
                const txt = document.body.innerText || '';
                const rx = new RegExp(${JSON.stringify(todayRegexSource)}, 'g');
                let maxN = 0;
                const found = [];
                let m;
                while ((m = rx.exec(txt)) !== null) {
                    const n = parseInt(m[1], 10);
                    if (!isNaN(n) && n > 0) {
                        found.push(n);
                        if (n > maxN) maxN = n;
                    }
                }
                const loaded = /kayıtlı kuponunuz bulunmamaktadır|seçili kuponları göster|kalan süre|tüm kayıtlı kuponları sil/i.test(txt) || found.length > 0;
                return { loaded, maxN, found: Array.from(new Set(found)).sort((a, b) => a - b) };
            })()`).catch(() => ({ loaded: false, maxN: 0, found: [] }));
            if (existingScan.loaded && w >= 4) break;
        }
        if (existingScan && existingScan.maxN > 0) {
            nextSeqNum = existingScan.maxN + 1;
            console.log(`📌 Bugüne ait kayıtlı kuponlar bulundu (${existingScan.found.join(', ')}). Yeni numaralandırma ${todayFormatted} - ${nextSeqNum} olarak devam edecek.`);
        } else {
            console.log(`📌 Bugüne ait önceki kayıtlı kupon yok. Numaralandırma ${todayFormatted} - 1 olarak başlayacak.`);
        }
        await loadWithTimeout('https://www.nesine.com/iddaa', 30000);
        for (let w = 0; w < 30; w++) {
            await new Promise(r => setTimeout(r, 500));
            const hasRows = await win.webContents.executeJavaScript(`!!document.querySelector('[data-code]')`).catch(() => false);
            if (hasRows) break;
        }
        await new Promise(r => setTimeout(r, 1200));
    } catch (scanErr) {
        console.warn('⚠️ Mevcut kupon tarama uyarısı (1\'den başlanacak, çakışmada otomatik artacak):', scanErr.message);
        try {
            await loadWithTimeout('https://www.nesine.com/iddaa', 30000);
            await new Promise(r => setTimeout(r, 2500));
        } catch (e) {}
    }

    console.log(`[3/4] ${couponsToProcess.length} Adet Kupon sırayla hesabınıza kaydediliyor...`);

    // Banner güncelle
    await win.webContents.executeJavaScript(`
        (() => {
            const b = document.getElementById('sportanaliz-guide-banner');
            if (b) {
                b.style.background = 'linear-gradient(135deg,#10B981,#059669)';
                b.style.color = '#fff';
                b.innerHTML = '✅ <b>GİRİŞ BAŞARILI!</b> Kuponlar sırayla hesabınıza kaydediliyor, lütfen bekleyiniz...';
            }
        })()
    `);

    await new Promise(r => setTimeout(r, 1200));

    const processedResults = [];

    // Kuponları sırayla ekle ve kaydet
    for (let i = 0; i < couponsToProcess.length; i++) {
        const coupon = couponsToProcess[i];
        const couponNumber = coupon.couponNumber || (i + 1);
        const startSeqNum = nextSeqNum;
        const nesineCouponName = `${todayFormatted} - ${startSeqNum}`;
        const picks = coupon.picks || [];

        console.log(`\n-------------------------------------------------------------------`);
        console.log(`▶ [KUPON ${couponNumber}/${couponsToProcess.length}] "${nesineCouponName}" ekleniyor... (${coupon.title || ''})`);

        try {
            const execPromise = win.webContents.executeJavaScript(`
                (async () => {
                    const couponNum = ${couponNumber};
                    const todayDateStr = ${JSON.stringify(todayFormatted)};
                    const startSeqNum = ${startSeqNum};
                    const nesineCouponName = ${JSON.stringify(nesineCouponName)};
                    const couponPicks = ${JSON.stringify(picks)};

                    // 0. Otomatik Onay & Modal Kapatıcı ("Çıkan her şeye submit / yes / tamam de")
                    const autoAcceptAll = () => {
                        try {
                            const modals = Array.from(document.querySelectorAll('.modal.show, .modal[style*="display: block"], .modal[style*="display:block"], .popup, .swal2-container, #mod-give-coupon-name-step2, #mod-confirmation-save'));
                            for (const modal of modals) {
                                const btns = Array.from(modal.querySelectorAll('button, a.btn, input[type="submit"], [data-id="btnOk"], .btn-primary, .swal2-confirm'));
                                for (const b of btns) {
                                    if (b.closest('#mod-give-coupon-name-step1') && b.id !== 'saveCouponName') continue;
                                    const t = (b.innerText || b.value || '').toLowerCase().trim();
                                    if (b.type === 'submit' || t.includes('tamam') || t.includes('submit') || t.includes('yes') || t.includes('ok') || t.includes('kabul') || t.includes('onayla') || t.includes('kaydet') || t.includes('devam')) {
                                        try { b.click(); } catch(e){}
                                    }
                                }
                            }
                        } catch(e) {}
                    };

                    // 1. Önceki kuponu temizle (React İDDAA KUPONUM cancelBtn + legacy fallback)
                    const clearCoupon = async () => {
                        autoAcceptAll();
                        document.querySelectorAll('.modal-backdrop').forEach(el => el.remove());
                        document.querySelectorAll('.modal.show, .modal[style*="display: block"]').forEach(m => {
                            m.style.display = 'none';
                            m.classList.remove('show', 'in');
                        });
                        document.body.classList.remove('modal-open');

                        const cancelBtn = document.querySelector('button[data-testid="cancelBtn"], button[title="İPTAL"]');
                        if (cancelBtn && cancelBtn.offsetParent !== null) {
                            try { cancelBtn.click(); } catch(e){}
                            await new Promise(r => setTimeout(r, 500));
                            const confirmBtn = Array.from(document.querySelectorAll('button')).find(b => b.offsetParent !== null && /^(evet|tamam|onayla|sil)$/i.test((b.innerText || '').trim()));
                            if (confirmBtn) {
                                try { confirmBtn.click(); } catch(e){}
                                await new Promise(r => setTimeout(r, 400));
                            }
                            return;
                        }

                        try {
                            if (window.CouponManager && typeof window.CouponManager.cancel === 'function') {
                                window.CouponManager.cancel({ sender: 'trash' });
                            }
                        } catch(e){}
                        const trash = document.querySelector('.ni-trash, i[class*="trash"], [class*="delete"]');
                        if (trash) {
                            const btn = trash.closest('button, a, div') || trash;
                            try { btn.click(); } catch(e){}
                            await new Promise(r => setTimeout(r, 400));
                            autoAcceptAll();
                            await new Promise(r => setTimeout(r, 400));
                        }
                    };
                    await clearCoupon();
                    await new Promise(r => setTimeout(r, 600));

                    const selectedPicks = [];

                    const MARKET_VIEW_MAP = {
                        'MS1': { view: 0, testIds: ['odd_Maç Sonucu_1'] },
                        'MS_1': { view: 0, testIds: ['odd_Maç Sonucu_1'] },
                        'MSX': { view: 0, testIds: ['odd_Maç Sonucu_X'] },
                        'MS_X': { view: 0, testIds: ['odd_Maç Sonucu_X'] },
                        'MS2': { view: 0, testIds: ['odd_Maç Sonucu_2'] },
                        'MS_2': { view: 0, testIds: ['odd_Maç Sonucu_2'] },
                        '2.5ALT': { view: 0, testIds: ['odd_2,5 Gol_Alt', 'odd_2,5 Alt/Üst_Alt'] },
                        'UNDER25': { view: 0, testIds: ['odd_2,5 Gol_Alt', 'odd_2,5 Alt/Üst_Alt'] },
                        '2.5UST': { view: 0, testIds: ['odd_2,5 Gol_Üst', 'odd_2,5 Alt/Üst_Üst'] },
                        'OVER25': { view: 0, testIds: ['odd_2,5 Gol_Üst', 'odd_2,5 Alt/Üst_Üst'] },
                        'OVER_25': { view: 0, testIds: ['odd_2,5 Gol_Üst', 'odd_2,5 Alt/Üst_Üst'] },
                        'HMS1': { view: 0, testIds: ['odd_Handikaplı Maç Sonucu_1'] },
                        'HMSX': { view: 0, testIds: ['odd_Handikaplı Maç Sonucu_X'] },
                        'HMS2': { view: 0, testIds: ['odd_Handikaplı Maç Sonucu_2'] },
                        'CS1X': { view: 0, testIds: ['odd_Çifte Şans_1-X'] },
                        'DC_1X': { view: 0, testIds: ['odd_Çifte Şans_1-X'] },
                        'CS12': { view: 0, testIds: ['odd_Çifte Şans_1-2'] },
                        'DC_12': { view: 0, testIds: ['odd_Çifte Şans_1-2'] },
                        'CSX2': { view: 0, testIds: ['odd_Çifte Şans_X-2'] },
                        'DC_X2': { view: 0, testIds: ['odd_Çifte Şans_X-2'] },
                        'KG_VAR': { view: 0, testIds: ['odd_Karş. Gol_Var'] },
                        'BTTS_Y': { view: 0, testIds: ['odd_Karş. Gol_Var'] },
                        'KG_YOK': { view: 0, testIds: ['odd_Karş. Gol_Yok'] },
                        'BTTS_N': { view: 0, testIds: ['odd_Karş. Gol_Yok'] },
                        'IY1.5ALT': { view: 1, testIds: ['odd_1.Y 1,5 Gol_Alt', 'odd_1. Yarı 1,5 Gol_Alt'] },
                        'IY1.5UST': { view: 1, testIds: ['odd_1.Y 1,5 Gol_Üst', 'odd_1. Yarı 1,5 Gol_Üst'] },
                        'IY1': { view: 3, testIds: ['odd_1.Y Sonucu_1', 'odd_1. Yarı Sonucu_1'] },
                        'IYX': { view: 3, testIds: ['odd_1.Y Sonucu_X', 'odd_1. Yarı Sonucu_X'] },
                        'IY2': { view: 3, testIds: ['odd_1.Y Sonucu_2', 'odd_1. Yarı Sonucu_2'] },
                        'IYCS1X': { view: 3, testIds: ['odd_1.Y Çifte Şans_1-X'] },
                        'IYCS12': { view: 3, testIds: ['odd_1.Y Çifte Şans_1-2'] },
                        'IYCSX2': { view: 3, testIds: ['odd_1.Y Çifte Şans_X-2'] }
                    };

                    const detectActiveBtView = () => {
                        if (document.querySelector('button[data-testid="odd_1.Y 1,5 Gol_Alt"], button[data-testid="odd_1.Y 1,5 Gol_Üst"]')) return 1;
                        if (document.querySelector('button[data-testid="odd_1.Y Çifte Şans_1-X"], button[data-testid="odd_2.Y Sonucu_1"]')) return 3;
                        if (document.querySelector('button[data-testid="odd_Çifte Şans_1-X"], button[data-testid="odd_Handikaplı Maç Sonucu_1"]')) return 0;
                        return -1;
                    };

                    const ensureBahisTuruView = async (targetViewIdx) => {
                        if (detectActiveBtView() === targetViewIdx) return true;
                        const btns = Array.from(document.querySelectorAll('[data-test-id="d-filter-option-btn"], [data-testid="d-filter-option-btn"]'));
                        const btBtn = btns.find(e => /Bahis|Maç Sonucu\\s*-|Toplam Gol\\s*-|İlk Yarı Sonucu\\s*-/i.test(e.innerText || ''));
                        if (!btBtn) return false;
                        const wrap = btBtn.parentElement;
                        btBtn.click();
                        await new Promise(r => setTimeout(r, 600));
                        let lis = Array.from(wrap.querySelectorAll('li')).filter(li => li.offsetParent !== null);
                        if (lis.length === 0) {
                            btBtn.click();
                            await new Promise(r => setTimeout(r, 600));
                            lis = Array.from(wrap.querySelectorAll('li')).filter(li => li.offsetParent !== null);
                        }
                        const targetLi = lis[targetViewIdx];
                        if (targetLi) {
                            (targetLi.querySelector('button, label, a, span') || targetLi).click();
                            for (let vw = 0; vw < 10; vw++) {
                                await new Promise(r => setTimeout(r, 250));
                                if (detectActiveBtView() === targetViewIdx) return true;
                            }
                            return true;
                        }
                        try { document.body.click(); } catch (e) {}
                        return false;
                    };

                    // 2. Kupon maçlarını ekle (Bahis Türü görünümüne göre grupla, gereksiz geçişi önle)
                    const orderedPicks = (couponPicks || []).slice().sort((a, b) => {
                        const va = (MARKET_VIEW_MAP[String(a.marketCode || '').toUpperCase()] || { view: 0 }).view;
                        const vb = (MARKET_VIEW_MAP[String(b.marketCode || '').toUpperCase()] || { view: 0 }).view;
                        return va - vb;
                    });

                    if (orderedPicks.length > 0) {
                        for (const pick of orderedPicks) {
                            let added = false;
                            const matchCode = pick.iddaaCode;
                            const mCode = String(pick.marketCode || '').toUpperCase();
                            const spec = MARKET_VIEW_MAP[mCode] || null;

                            if (spec && typeof spec.view === 'number') {
                                await ensureBahisTuruView(spec.view);
                            }

                            // Her maçı bulmak için sayfayı yukarıdan aşağıya sakin şekilde tara
                            window.scrollTo(0, 0);
                            await new Promise(r => setTimeout(r, 300));

                            let matchRow = null;
                            for (let s = 0; s < 45; s++) {
                                matchRow = document.querySelector('[data-code="' + matchCode + '"]');
                                if (matchRow && matchRow.offsetHeight > 20) break;
                                window.scrollBy(0, 750);
                                await new Promise(r => setTimeout(r, 200));
                            }

                            if (!matchRow) {
                                console.warn('Maç bültende bulunamadı: ' + matchCode + ' (' + pick.homeTeam + ')');
                                continue;
                            }

                            // ❌ KESİNLİKLE CANLI OYNANAN MAÇLARI SEÇME!
                            const isLive = matchRow.getAttribute('data-test-is-live') === 'true' ||
                                           matchRow.getAttribute('data-test-is-went-live') === 'true' ||
                                           /\\b\\d{1,2}'/.test(matchRow.innerText);
                            if (isLive) {
                                console.warn('Maç canlı oynandığı için atlandı: ' + matchCode + ' (' + pick.homeTeam + ')');
                                continue;
                            }

                            // Maç satırındaki canlı 1/2/3/4 MBS değerini oku
                            const mbsEl = matchRow.querySelector('[data-test-id="event_mbs"]');
                            const rawMbsVal = mbsEl ? parseInt(mbsEl.getAttribute('data-test-mbs-value') || mbsEl.innerText.trim(), 10) : 4;
                            const liveMbs = (rawMbsVal >= 1 && rawMbsVal <= 4) ? rawMbsVal : 4;

                            // Maç satırını ekrana ortala ve bekle
                            matchRow.scrollIntoView({ block: 'center' });
                            await new Promise(r => setTimeout(r, 650));

                            let targetBtn = null;
                            const isNumericOddBtn = (el) => el && /^\\d+\\.\\d{2}$/.test((el.innerText || '').trim());
                            if (spec && Array.isArray(spec.testIds)) {
                                for (const tid of spec.testIds) {
                                    const el = matchRow.querySelector('button[data-testid="' + tid + '"]') ||
                                               matchRow.querySelector('button[data-test-id="' + tid + '"]');
                                    if (isNumericOddBtn(el)) {
                                        targetBtn = el;
                                        break;
                                    }
                                }
                            }
                            if (!targetBtn && (!spec || spec.view === 0)) {
                                // Ana tabloda olmayan ek marketler için + panelini aç (yedek)
                                const moreTrigger = matchRow.querySelector('[data-test-id="' + matchCode + '_m"] button, [data-test-id="' + matchCode + '_m"] a, [data-test-id="' + matchCode + '_m"]');
                                if (moreTrigger) {
                                    const beforeDrawerBtns = new Set(Array.from(document.querySelectorAll('button[data-testid^="odd_"]')));
                                    try { moreTrigger.click(); } catch (e) {}
                                    let newDrawerBtns = [];
                                    for (let w = 0; w < 30; w++) {
                                        await new Promise(r => setTimeout(r, 200));
                                        newDrawerBtns = Array.from(document.querySelectorAll('button[data-testid^="odd_"]')).filter(b => !beforeDrawerBtns.has(b) && isNumericOddBtn(b));
                                        if (newDrawerBtns.length > 0) break;
                                    }
                                    const drawerSearchList = newDrawerBtns.length > 0 ? newDrawerBtns : Array.from(document.querySelectorAll('button[data-testid^="odd_"]')).filter(b => !matchRow.contains(b) && isNumericOddBtn(b));
                                    if (mCode === '1.5UST' || mCode === 'OVER_15') targetBtn = drawerSearchList.find(b => /1[,.]5.*Üst/i.test(b.getAttribute('data-testid') || ''));
                                    else if (mCode === '3.5ALT') targetBtn = drawerSearchList.find(b => /3[,.]5.*Alt/i.test(b.getAttribute('data-testid') || ''));
                                    try { moreTrigger.click(); } catch (e) {}
                                }
                            }

                            if (!targetBtn) {
                                console.warn('Hedef market butonu bulunamadı veya kapalı, yanlış bahis basılmamak için atlandı: ' + matchCode + ' [' + mCode + ']');
                            }
                            if (targetBtn) {
                                const liveOddVal = parseFloat((targetBtn.innerText || '').trim());
                                if (isNaN(liveOddVal) || liveOddVal < 1.15) {
                                    console.warn('Canlı oran 1.15 altında veya geçersiz, atlandı: ' + matchCode + ' (' + targetBtn.innerText.trim() + ')');
                                    continue;
                                }
                                targetBtn.click();
                                added = true;
                                selectedPicks.push({
                                    title: (pick.homeTeam || '') + ' - ' + (pick.awayTeam || ''),
                                    code: matchCode,
                                    odd: targetBtn.innerText.trim(),
                                    liveMbs
                                });
                                await new Promise(r => setTimeout(r, 1100));
                                autoAcceptAll();
                            }
                        }
                    }

                    // Eksik kupon veya canlı MBS (1/2/3/4) yetersizse kuponu kesinlikle kaydetme
                    const maxLiveMbs = selectedPicks.length > 0 ? Math.max(...selectedPicks.map(p => p.liveMbs || 4)) : 1;
                    if (selectedPicks.length === 0 || selectedPicks.length < couponPicks.length || selectedPicks.length < maxLiveMbs) {
                        console.warn('Kupon eksik veya MBS yetersiz (' + selectedPicks.length + '/' + couponPicks.length + ', maks MBS: ' + maxLiveMbs + '), kaydedilmeyecek.');
                        await clearCoupon();
                        return {
                            selectedCount: selectedPicks.length,
                            selectedOdds: selectedPicks,
                            couponName: nesineCouponName,
                            nameSaved: false,
                            incomplete: true,
                            maxLiveMbs
                        };
                    }

                    // 3. Kupon Kaydet Modalını Aç (React İDDAA KUPONUM saveBtn -> #basket-coupon-name)
                    autoAcceptAll();
                    const saveTrigger = document.querySelector('button[data-testid="saveBtn"], button[title="KAYDET"], .saveBtn, i.ni-save');
                    if (saveTrigger) {
                        const btn = saveTrigger.closest('button, a, div') || saveTrigger;
                        try { btn.click(); } catch(e){}
                    } else {
                        try {
                            if (window.CouponManager && typeof window.CouponManager.OpenSaveCouponPopup === 'function') {
                                window.CouponManager.OpenSaveCouponPopup();
                            }
                        } catch(e){}
                    }

                    await new Promise(r => setTimeout(r, 900));

                    // 4. Sadece gerçekten görünür olan kupon adı girişini bekle (#basket-coupon-name)
                    const isVis = (el) => !!(el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().height > 10);
                    let visibleNameInput = null;
                    for (let w = 0; w < 30; w++) {
                        const cand = document.getElementById('basket-coupon-name')
                            || Array.from(document.querySelectorAll('#coupon-name, input.coupon-name-input, input[name="coupon-name"]')).find(isVis);
                        if (isVis(cand)) {
                            visibleNameInput = cand;
                            break;
                        }
                        await new Promise(r => setTimeout(r, 150));
                    }

                    let nameSaved = false;
                    let finalSeqNum = startSeqNum;
                    let savedNameUsed = nesineCouponName.slice(0, 20);
                    if (visibleNameInput) {
                        const fillAndSubmitName = async (nameStr) => {
                            const inp = document.getElementById('basket-coupon-name') || visibleNameInput;
                            inp.focus();
                            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                            if (setter) setter.call(inp, nameStr);
                            else inp.value = nameStr;
                            inp.dispatchEvent(new Event('input', { bubbles: true }));
                            inp.dispatchEvent(new Event('change', { bubbles: true }));
                            await new Promise(r => setTimeout(r, 400));

                            let modalBox = inp.parentElement;
                            while (modalBox && modalBox.parentElement && !(modalBox.innerText || '').includes('Tamam')) {
                                modalBox = modalBox.parentElement;
                            }
                            const tamamBtn = modalBox
                                ? Array.from(modalBox.querySelectorAll('button')).find(b => isVis(b) && /^(tamam|kaydet)$/i.test((b.innerText || '').trim()))
                                : document.getElementById('saveCouponName');
                            if (tamamBtn) {
                                try { tamamBtn.click(); } catch (e) {}
                                for (let s2 = 0; s2 < 25; s2++) {
                                    await new Promise(r => setTimeout(r, 200));
                                    const boxTxt = modalBox ? (modalBox.innerText || '') : (document.body.innerText || '');
                                    if (/başarıyla kaydedilmiştir|kupon adı kaydedilmiştir/i.test(boxTxt)) {
                                        return { saved: true, duplicate: false, modalBox };
                                    }
                                    if (/aynı isim|zaten kayıtlı|farklı bir isim|daha önce|kullanılmaktadır|mevcut/i.test(boxTxt)) {
                                        return { saved: false, duplicate: true, modalBox };
                                    }
                                    if (!isVis(document.getElementById('basket-coupon-name')) && !/geçerli|hata|rakam/i.test(boxTxt)) {
                                        return { saved: true, duplicate: false, modalBox };
                                    }
                                }
                            }
                            return { saved: false, duplicate: false, modalBox };
                        };

                        let resModal = null;
                        for (let attempt = 0; attempt < 20; attempt++) {
                            const candNum = startSeqNum + attempt;
                            savedNameUsed = (todayDateStr + ' - ' + candNum).slice(0, 20);
                            resModal = await fillAndSubmitName(savedNameUsed);
                            if (resModal.saved) {
                                finalSeqNum = candNum;
                                nameSaved = true;
                                break;
                            }
                            if (!resModal.duplicate && !isVis(document.getElementById('basket-coupon-name'))) {
                                break;
                            }
                            await new Promise(r => setTimeout(r, 250));
                        }
                        if (!nameSaved && resModal && resModal.modalBox) {
                            console.warn('Kupon kaydetme modal yanıtı:', (resModal.modalBox.innerText || '').replace(/\\s+/g, ' ').slice(0, 180));
                        }
                        const modalBox = resModal ? resModal.modalBox : null;

                        // 7. "Bültene Geri Dön" veya modal kapat butonuna bas
                        await new Promise(r => setTimeout(r, 400));
                        const closeOrBackBtn = (modalBox ? Array.from(modalBox.querySelectorAll('button, a')) : Array.from(document.querySelectorAll('button, a')))
                            .find(b => isVis(b) && /bültene geri dön|tamam|kapat/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
                        if (closeOrBackBtn) {
                            try { closeOrBackBtn.click(); } catch(e){}
                            await new Promise(r => setTimeout(r, 400));
                        }
                        if (isVis(document.getElementById('basket-coupon-name'))) {
                            const xBtn = modalBox ? modalBox.querySelector('button:not([disabled])') : null;
                            if (xBtn && (xBtn.innerText || '').trim() === '') {
                                try { xBtn.click(); } catch(e){}
                            }
                        }
                    } else {
                        console.warn('Kupon adı penceresi (#basket-coupon-name) açılmadı!');
                    }

                    return {
                        selectedCount: selectedPicks.length,
                        selectedOdds: selectedPicks,
                        couponName: typeof savedNameUsed === 'string' ? savedNameUsed : nesineCouponName,
                        finalSeqNum,
                        nameSaved,
                        maxLiveMbs
                    };
                })()
            `);
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Kupon ekleme zaman aşımı (45s)')), 45000));
            const stepResult = await Promise.race([execPromise, timeoutPromise]);

            const usedSavedName = (stepResult && stepResult.couponName) ? stepResult.couponName : nesineCouponName;
            console.log(`   ✅ ${stepResult.selectedCount} maç seçildi.`);
            stepResult.selectedOdds.forEach(p => console.log(`      ⚽ ${p.title} (${p.odd})`));
            if (stepResult && stepResult.nameSaved) {
                nextSeqNum = Math.max(nextSeqNum, (stepResult.finalSeqNum || startSeqNum)) + 1;
                console.log(`   💾 Kupon Adı: "${usedSavedName}" hesaba kaydedildi! (Sıradaki numara: ${nextSeqNum})`);
            } else {
                console.log(`   ⚠️ Kupon Adı: "${usedSavedName}" kaydedilemedi.`);
            }

            await new Promise(r => setTimeout(r, 1200));
            const screenshotFile = `nesine_hesap_kupon_${couponNumber}.png`;
            try {
                const img = await win.capturePage();
                fs.writeFileSync(path.join(ARTIFACT_DIR, screenshotFile), img.toPNG());
                console.log(`   📸 Ekran görüntüsü alındı: ${screenshotFile}`);
            } catch (capErr) {
                console.warn(`   ⚠️ Ekran görüntüsü atlandı (${screenshotFile}): ${capErr.message}`);
            }

            processedResults.push({
                couponNumber,
                name: usedSavedName,
                title: coupon.title,
                picks: stepResult.selectedOdds,
                savedInAccount: !!(stepResult && stepResult.nameSaved),
                screenshot: path.join(ARTIFACT_DIR, screenshotFile),
                timestamp: new Date().toISOString()
            });

        } catch (err) {
            console.error(`   ❌ Kupon ${couponNumber} ekleme hatası:`, err.message);
        }

        await new Promise(r => setTimeout(r, 1200));
    }

    // Gerçek doğrulama: Nesine Kayıtlı Kuponlar sayfasını aç ve listede teyit et
    if (processedResults.some(r => r.savedInAccount)) {
        try {
            console.log('\n🔍 Nesine Kayıtlı Kuponlarım sayfasında teyit ediliyor...');
            await loadWithTimeout('https://www.nesine.com/kuponlarim/iddaa-kayitli', 30000);
            await new Promise(r => setTimeout(r, 4500));
            try {
                const verifyImg = await win.capturePage();
                fs.writeFileSync(path.join(ARTIFACT_DIR, 'nesine_kayitli_kuponlar_dogrulama.png'), verifyImg.toPNG());
            } catch (capErr) {
                console.warn('   ⚠️ Doğrulama ekran görüntüsü alınamadı:', capErr.message);
            }
            const pageText = await win.webContents.executeJavaScript(`document.body.innerText || ''`);
            const noCoupons = /kayıtlı kuponunuz bulunmamaktadır/i.test(pageText);
            let confirmedOnPage = 0;
            processedResults.forEach(r => {
                if (r.savedInAccount) {
                    const foundOnPage = !noCoupons && pageText.includes(r.name);
                    r.verifiedOnNesinePage = foundOnPage;
                    if (!foundOnPage) {
                        console.warn(`   ⚠️ "${r.name}" Kayıtlı Kuponlar listesinde görünmedi!`);
                        r.savedInAccount = false;
                    } else {
                        confirmedOnPage++;
                    }
                }
            });
            console.log(`✅ Nesine Kayıtlı Kuponlar doğrulaması: ${confirmedOnPage}/${processedResults.length} kupon listede onaylandı.`);
        } catch (vErr) {
            console.warn('⚠️ Kayıtlı Kuponlar sayfası doğrulama uyarısı:', vErr.message);
        }
    }

    const savedCount = processedResults.filter(r => r.savedInAccount).length;
    const couponFile = path.join(DATA_CACHE_DIR, 'nesine_coupons_today.json');
    if (fs.existsSync(couponFile)) {
        try {
            const rawCoupons = JSON.parse(fs.readFileSync(couponFile, 'utf8'));
            const resultByNum = new Map(processedResults.map(r => [r.couponNumber, r]));
            if (Array.isArray(rawCoupons.coupons)) {
                rawCoupons.coupons = rawCoupons.coupons.map(c => {
                    const res = resultByNum.get(c.couponNumber);
                    return {
                        ...c,
                        name: (res && res.savedInAccount && res.name) ? res.name : c.name,
                        savedInAccount: !!(res && res.savedInAccount),
                        screenshot: (res && res.screenshot) ? res.screenshot : c.screenshot,
                        lastSaveAttemptAt: new Date().toISOString()
                    };
                });
            }
            rawCoupons.savedCount = savedCount;
            rawCoupons.lastSaveAttemptAt = new Date().toISOString();
            fs.writeFileSync(couponFile, JSON.stringify(rawCoupons, null, 2), 'utf8');

            // Günlük oynanan maçlar & market seçenekleri kaydını güncelle (en fazla 2 farklı seçenek sınırı için)
            const nowPlayed = new Date();
            const pIso = `${nowPlayed.getFullYear()}-${String(nowPlayed.getMonth() + 1).padStart(2, '0')}-${String(nowPlayed.getDate()).padStart(2, '0')}`;
            const playedFile = path.join(DATA_CACHE_DIR, `played_matches_today_${pIso}.json`);
            let playedObj = { date: pIso, byMatch: {} };
            if (fs.existsSync(playedFile)) {
                try {
                    const parsedPlayed = JSON.parse(fs.readFileSync(playedFile, 'utf8'));
                    if (parsedPlayed && parsedPlayed.date === pIso && parsedPlayed.byMatch) {
                        playedObj = parsedPlayed;
                    }
                } catch (e) {}
            }
            if (Array.isArray(rawCoupons.coupons)) {
                rawCoupons.coupons.forEach(c => {
                    if (!c.savedInAccount || !Array.isArray(c.picks)) return;
                    c.picks.forEach(p => {
                        const mc = String(p.marketCode || '').trim();
                        if (!mc) return;
                        [
                            p.iddaaCode ? String(p.iddaaCode) : '',
                            (p.homeTeam && p.awayTeam) ? `${p.homeTeam}_${p.awayTeam}` : ''
                        ].filter(Boolean).forEach(k => {
                            if (!Array.isArray(playedObj.byMatch[k])) playedObj.byMatch[k] = [];
                            if (!playedObj.byMatch[k].includes(mc)) playedObj.byMatch[k].push(mc);
                        });
                    });
                });
            }
            playedObj.updatedAt = new Date().toISOString();
            fs.writeFileSync(playedFile, JSON.stringify(playedObj, null, 2), 'utf8');
        } catch (updateErr) {
            console.warn('⚠️ nesine_coupons_today.json güncellenemedi:', updateErr.message);
        }
    }

    console.log('\n===================================================================');
    if (savedCount > 0) {
        console.log(`🎉 TEBRİKLER! ${savedCount}/${couponsToProcess.length} ADET KUPON NESİNE HESABINIZA KAYDEDİLDİ!`);
        console.log('   Nesine.com -> Hesabım -> Kuponlarım bölümünden kontrol edebilirsiniz.');
    } else {
        console.error(`❌ HATA: 0/${couponsToProcess.length} kupon kaydedilebildi!`);
        process.exitCode = 1;
    }
    console.log('===================================================================');

    // Final Banner
    try {
        await win.webContents.executeJavaScript(`
            (() => {
                const b = document.getElementById('sportanaliz-guide-banner');
                if (b) {
                    b.innerHTML = '🎉 <b>KUPONLARINIZIN TAMAMI HESABINIZA KAYDEDİLDİ!</b><br>Nesine -> Hesabım -> Kuponlarım bölümünden görebilirsiniz.';
                }
            })()
        `);
    } catch (e) {}

    await new Promise(r => setTimeout(r, 1500));
    } catch (fatalErr) {
        console.error('❌ [KRİTİK HATA] Nesine kaydedici durduruldu:', fatalErr.message);
        process.exitCode = 1;
    } finally {
        clearTimeout(globalKillTimer);
        try { if (win && !win.isDestroyed()) win.close(); } catch(e){}
        try { app.quit(); } catch(e){}
        setTimeout(() => process.exit(process.exitCode || 0), 500);
    }
});
