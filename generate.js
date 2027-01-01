/**
 * イマココ怪談 - 生成パイプライン(ブラウザ完結MVP)
 * 位置情報 → 錨収集(逆ジオ/Wikipedia/災害伝承碑) → Gemini生成 → IndexedDB保存 → ビューアへ
 *
 * 注意: MVPはAPIキーをブラウザ保存して直接呼ぶ(検証用)。公開時はserverlessプロキシ化。
 */

// ---------- 診断ログ(画面のログパネル+console に出力) ----------
const Logger = (() => {
    const lines = [];
    let el = null;
    function ts() {
        const d = new Date();
        return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
    }
    function log(level, msg, data) {
        let line = `[${ts()}] [${level}] ${msg}`;
        if (data !== undefined) {
            try {
                line += " | " + (typeof data === "string" ? data : JSON.stringify(data));
            } catch (e) { line += " | " + String(data); }
        }
        lines.push(line);
        (level === "ERROR" ? console.error : console.log)(line);
        if (!el) el = document.getElementById("log-output");
        if (el) {
            el.textContent = lines.join("\n");
            el.scrollTop = el.scrollHeight;
        }
    }
    return {
        info: (m, d) => log("INFO", m, d),
        warn: (m, d) => log("WARN", m, d),
        error: (m, d) => log("ERROR", m, d),
        text: () => lines.join("\n"),
        clear: () => { lines.length = 0; if (el) el.textContent = ""; }
    };
})();

// ---------- Gemini クライアント(リトライ+フォールバック) ----------
// モデル一覧は公式ドキュメント(Release notes / Pricing)で2026-10-07時点を確認:
//   gemini-3.8-flash    … 最新・最も賢いFlash(2026-09 GA)。本命
//   gemini-3.6-flash    … 1世代前のFlash(2026-07 GA)。同価格のフォールバック
//   gemini-flash-latest … 最新Flashへのエイリアス(将来の自動追従。最終保険)
// ※ 2.5系は2026-09-18から「過去に使ったユーザーのみ」に制限 → 新規ユーザーのキーでは使えないため除外
// ※ モデルは更新が速い。BUGLOG #9/#17 のとおり半年ごとに公式ドキュメントで要再確認
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
// 2026-12-25: 公式の料金表で「無料枠あり」を確認したものだけを、質の高い順に並べる。混雑・上限のときは次へ切り替える
const GEMINI_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-helium", "gemini-4-hydrogen"];
// flash-lite は自動の切り替え先に入れない（2026-12-25の試作で、話が崩れカードも生かせなかった）。設定で選んだときだけ使う

// 実費の目安表示用(USD / 100万トークン。公式Pricing 2026-12-25確認。3.6/3.8は2027-01-01から2倍)
const PRICE_UP = Date.now() >= Date.UTC(2027, 0, 1, 8);   // 太平洋時間の2027年1月1日0時
const GEMINI_PRICES = {
    "gemini-3.8-flash":       PRICE_UP ? { in: 1.50, out: 7.50 } : { in: 0.75, out: 3.75 },
    "gemini-3.6-flash":       PRICE_UP ? { in: 1.50, out: 7.50 } : { in: 0.75, out: 3.75 },
    "gemini-helium":          { in: 1.50, out: 7.50 },
    "gemini-4-hydrogen":      { in: 1.50, out: 7.50 },
    "gemini-3.5-flash-lite":  { in: 0.30, out: 2.50 },
    "gemini-3.1-pro-preview": { in: 2.00, out: 12.00 }
};
const YEN_PER_USD = 150;

// 無料枠の「1日の上限」に届いたモデルは、その日（太平洋時間）のあいだ飛ばす
const EXHAUST_KEY = "imakoko_quota_done";
function quotaDay() {
    try { return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date()); }
    catch (e) { return new Date().toISOString().slice(0, 10); }
}
function quotaDone(keyTail) {
    try {
        const o = JSON.parse(localStorage.getItem(EXHAUST_KEY) || "{}");
        return (o.day === quotaDay() && o.key === keyTail && Array.isArray(o.models)) ? o.models : [];
    } catch (e) { return []; }
}
function markQuotaDone(keyTail, model) {
    try {
        const models = [...new Set([...quotaDone(keyTail), model])];
        localStorage.setItem(EXHAUST_KEY, JSON.stringify({ day: quotaDay(), key: keyTail, models }));
    } catch (e) { /* 覚えられなくても動作に影響なし */ }
}

// 無料枠のキーかどうか（2026-12-30）。上限エラーに「FreeTier」と書かれていたキーだけを7日間「無料」と覚える。
// 分からないキーは有料とみなし、同時に頼まない（二重の課金を防ぐ）
const FREE_KEY = "imakoko_free_key";
function isFreeKey(keyTail) {
    try {
        const o = JSON.parse(localStorage.getItem(FREE_KEY) || "{}");
        return o.key === keyTail && Date.now() - o.at < 7 * 86400000;
    } catch (e) { return false; }
}
function markFreeKey(keyTail) {
    try { localStorage.setItem(FREE_KEY, JSON.stringify({ key: keyTail, at: Date.now() })); } catch (e) { /* 覚えられなければ有料とみなすだけ */ }
}

/**
 * 話を書かせる（2026-12-25）。
 *  - 失敗（混雑503・上限429など）したら、待たずに次のモデルへ
 *  - 無料枠と確認できたキーだけ: 35秒たっても返事が無ければ、待ちながら次のモデルにも頼み、先に書けたほうを使う（残りは取り消す）
 *  - 一巡して全部だめなら、少し待ってもう一巡。全体で約3分で諦める
 * opts.onSwitch(次のモデル名): 切り替えの瞬間に呼ぶ。使ったモデルは callGemini.lastModel に残る。
 */
async function callGemini(apiKey, prompt, preferredModel, opts) {
    const o = Object.assign({ hedgeMs: 35000, timeoutMs: 100000, totalMs: 180000, restMs: 6000 }, opts || {});
    const keyTail = String(apiKey).slice(-4);
    const all = preferredModel ? [preferredModel, ...GEMINI_MODELS.filter(m => m !== preferredModel)] : GEMINI_MODELS;
    const dead = new Set(quotaDone(keyTail));       // 今日の上限に届いたもの・このキーで使えないもの
    const startedAt = Date.now(), flying = new Map();   // 返事待ち: モデル名 → { ctrl, p }
    let lastErr = null, tried = 0;

    const ask = async (model, ctrl) => {
        const timer = setTimeout(() => ctrl.abort(), o.timeoutMs);
        try {
            Logger.info(`Gemini呼び出し: ${model} (${tried}回目)`);
            const t0 = performance.now();
            const res = await fetch(`${GEMINI_API_BASE}/models/${model}:generateContent`, {
                method: "POST",
                signal: ctrl.signal,
                headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
                body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
            });
            const body = await res.text();
            if (!res.ok) {
                const err = new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
                err.status = res.status; err.body = body;
                throw err;
            }
            const data = JSON.parse(body);
            const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("");
            Logger.info(`Gemini応答: ${model}, ${Math.round(performance.now() - t0)}ms, ${text.length}文字`);
            // 実際のトークン数と実費の目安(思考トークンも出力側として課金される。無料枠のキーなら0円)
            const u = data.usageMetadata || {}, price = GEMINI_PRICES[model];
            const outTok = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
            const yen = price
                ? (((u.promptTokenCount || 0) * price.in + outTok * price.out) / 1e6 * YEN_PER_USD).toFixed(2) + "円"
                : "(単価未登録)";
            Logger.info("使用量", { in: u.promptTokenCount, out: u.candidatesTokenCount, thinking: u.thoughtsTokenCount, 目安: yen });
            if (!text.trim()) throw new Error("空の応答");
            return { model, text };
        } catch (e) {
            return { model, err: e.name === "AbortError" ? Object.assign(new Error("混雑のため時間切れ"), { timeout: true }) : e };
        } finally { clearTimeout(timer); }
    };

    try {
        for (let round = 0; round < 2; round++) {
            if (round) await new Promise(r => setTimeout(r, o.restMs));
            const queue = all.filter(m => !dead.has(m));
            if (!queue.length) break;
            while (queue.length || flying.size) {
                const left = o.totalMs - (Date.now() - startedAt);
                if (left <= 0) break;
                if (queue.length && (!flying.size || flying.hedge)) {
                    const model = queue.shift();
                    if (tried && o.onSwitch) o.onSwitch(model);
                    tried++;
                    const ctrl = new AbortController();
                    flying.set(model, { ctrl, p: ask(model, ctrl) });
                    flying.hedge = false;
                }
                let wake; const pause = new Promise(r => { wake = setTimeout(() => r(null), Math.min(left, queue.length ? o.hedgeMs : left)); });
                const got = await Promise.race([pause, ...[...flying.values()].map(f => f.p)]);
                clearTimeout(wake);
                if (!got) { flying.hedge = isFreeKey(keyTail); continue; }   // 返事が遅い → 無料のキーなら次のモデルにも頼む。それ以外は待つ
                flying.delete(got.model);
                if (got.text) { callGemini.lastModel = got.model; return got.text; }
                const e = got.err; lastErr = e;
                Logger.warn(`Gemini失敗: ${got.model}`, { status: e.status, message: String(e.message).slice(0, 200) });
                if (/API_KEY_INVALID|API key not valid|API key expired/i.test(String(e.body || e.message))) {
                    throw new Error("APIキーが無効です。設定欄のキーを確認してください。");
                }
                if (e.status === 429 && /FreeTier/i.test(e.body || "")) markFreeKey(keyTail);
                if (e.status === 429 && /PerDay/i.test(e.body || "")) { dead.add(got.model); markQuotaDone(keyTail, got.model); }
                else if (e.status === 404 || e.status === 400 || e.status === 403) dead.add(got.model);   // このキーでは使えないモデル
                flying.hedge = true;                                // 失敗 → すぐ次へ
            }
            if (Date.now() - startedAt >= o.totalMs) break;
        }
    } finally { for (const f of flying.values()) f.ctrl.abort(); }
    if (all.every(m => dead.has(m)) && quotaDone(keyTail).length) {
        throw new Error("無料枠の、今日の回数を使い切りました。日本時間の夕方（16〜17時ごろ）に戻ります。");
    }
    if (lastErr && /Failed to fetch|NetworkError|Load failed/i.test(String(lastErr.message))) throw lastErr;
    throw new Error("いまAIが混み合っていて、話を作れませんでした。少し時間をおいて、もう一度お試しください。");
}

// ---------- 錨収集(すべて失敗しても②フォールバックで生成は成立する) ----------

async function fetchJson(url, timeoutMs = 8000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok) throw new Error("HTTP " + res.status);
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

/** 逆ジオコーディング: 町名・住所(GSI + Nominatim 併用) */
async function reverseGeocode(lat, lon) {
    const result = { town: null, address: null, placeType: null, prefecture: "", city: "", ward: "" };
    try {
        const gsi = await fetchJson(`https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress?lat=${lat}&lon=${lon}`);
        result.town = gsi.results?.lv01Nm || null;
        if (typeof ImakokoPrefs !== "undefined") result.prefecture = ImakokoPrefs.fromMuniCd(gsi.results?.muniCd);
        Logger.info("逆ジオ(GSI)", { town: result.town });
    } catch (e) {
        Logger.warn("逆ジオ(GSI)失敗(非公式APIのため許容)", String(e.message || e.name));
    }
    try {
        const nomi = await fetchJson(`https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=jsonv2&accept-language=ja&zoom=16`);
        result.address = nomi.display_name || null;
        if (!result.prefecture && typeof ImakokoPrefs !== "undefined") result.prefecture = ImakokoPrefs.fromText(result.address);
        result.placeType = nomi.category && nomi.type ? `${nomi.category}/${nomi.type}` : null;
        const na = nomi.address || {};
        result.city = na.city || na.town || na.village || "";          // 市区町村(待ち時間の「〇〇市〇〇付近」用)
        result.ward = /区$/.test(na.city_district || "") ? na.city_district : (/区$/.test(na.suburb || "") ? na.suburb : "");
        if (!result.town) {
            const a = na;
            result.town = a.neighbourhood || a.suburb || a.quarter || a.city_district || a.town || a.village || null;
        }
        Logger.info("逆ジオ(Nominatim)", { address: result.address, type: result.placeType });
    } catch (e) {
        Logger.warn("逆ジオ(Nominatim)失敗", String(e.message || e.name));
    }
    return result;
}

/** Wikipedia: 周辺記事の冒頭を取得(近い順。CC BY-SA、出典リンクをcreditsに残す) */
// ---------- 2026-10-10: いわくを探しに行く（Wikipediaの「座標の近く×怖い言葉」検索） ----------
// 近い記事を取るだけだと駅・学校ばかりになるため、祟り・供養・処刑・事故などの言葉を含む近くの記事を探し、
// 該当する一節を「いわく」の錨にする。点数（いわくの濃さ）で並べ、濃いものを話の芯に回す。
// テスト中（企画者判断 2026-10-10）: 事件・事故・死をぼかさずに使う → IWAKU_UNBLURRED。戻すときは false に。
const IWAKU_UNBLURRED = true;
const IWAKU_WORDS = [
    ["祟", 6], ["怨霊", 6], ["亡霊", 6], ["幽霊", 6], ["心霊", 5], ["怪談", 5], ["怪異", 5], ["妖怪", 4], ["呪", 5],
    ["処刑", 5], ["刑場", 5], ["晒し首", 5], ["首塚", 5], ["生き埋め", 5], ["人柱", 6], ["投げ込み", 4], ["無縁", 4],
    ["遺体", 4], ["死体", 4], ["殺害", 4], ["殺人", 4], ["心中", 4], ["自殺", 4], ["溺死", 4], ["水死", 4], ["焼死", 4],
    ["事故", 3], ["事件", 3], ["惨事", 4], ["空襲", 3], ["震災", 3], ["火災", 2], ["水難", 4], ["疫病", 3],
    ["供養", 3], ["慰霊", 3], ["鎮魂", 3], ["塚", 2], ["墓", 2], ["怪", 1],
    ["噂", 4], ["言い伝え", 3], ["伝承", 2], ["いわく", 4], ["曰く", 3], ["化け", 3], ["狐", 2], ["狸", 2], ["河童", 3], ["鬼", 2],
    ["井戸", 2], ["沼", 1], ["淵", 2], ["池", 1]
];
const IWAKU_QUERY = "祟り OR 幽霊 OR 怨霊 OR 心霊 OR 処刑 OR 刑場 OR 首塚 OR 人柱 OR 供養塔 OR 慰霊 OR 事故 OR 事件 OR 心中 OR 噂 OR 言い伝え OR 怪異 OR 妖怪";
function iwakuScore(text) {
    const t = String(text || "").replace(/伝説の(?!地)/g, "");   // 「伝説のラーメン店」のような褒め言葉は除く
    let sc = 0;
    for (const [w, pt] of IWAKU_WORDS) if (t.includes(w)) sc += pt;
    return sc;
}
/** 本文から、いわくの言葉を含む文を濃い順に2〜3文抜き出す（400字まで） */
function iwakuExcerpt(full) {
    const sents = String(full || "").replace(/={2,}[^=]*={2,}/g, " ").replace(/\s+/g, " ").split(/(?<=。)/).map(x => x.trim()).filter(x => x.length > 8);
    const ranked = sents.map((x, i) => ({ x, i, sc: iwakuScore(x) })).filter(o => o.sc >= 3)
        .sort((a, b) => b.sc - a.sc).slice(0, 3).sort((a, b) => a.i - b.i);
    let out = ranked.map(o => o.x).join("");
    return out.length > 400 ? out.slice(0, 398) + "……" : out;
}
async function fetchIwakuAnchors(lat, lon) {
    const anchors = [];
    try {
        const q = `nearcoord:3km,${lat.toFixed(5)},${lon.toFixed(5)} ${IWAKU_QUERY}`;
        const res = await fetchJson(`https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=20&srprop=snippet&format=json&origin=*`, 8000);
        const hits = (res.query?.search || [])
            .map(h => ({ title: h.title, sc: iwakuScore(h.title + " " + String(h.snippet || "").replace(/<[^>]+>/g, "")) }))
            .filter(h => h.sc >= 6)              // 「事故」1語だけの施設記事などを落とす
            .sort((a, b) => b.sc - a.sc)
            .slice(0, 8);
        if (!hits.length) { Logger.info("いわく検索", "(該当なし)"); return anchors; }
        // 座標（距離）と本文（いわくの一節）を取りにいく
        const coord = await fetchJson(`https://ja.wikipedia.org/w/api.php?action=query&prop=coordinates&titles=${encodeURIComponent(hits.map(h => h.title).join("|"))}&format=json&origin=*`, 6000).catch(() => ({}));
        const distBy = {};
        Object.values(coord.query?.pages || {}).forEach(p => {
            const c = p.coordinates && p.coordinates[0];
            if (c) distBy[p.title] = Math.round(haversine(lat, lon, c.lat, c.lon));
        });
        const bodies = await Promise.all(hits.slice(0, 6).map(h =>
            fetchJson(`https://ja.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&redirects=1&titles=${encodeURIComponent(h.title)}&format=json&origin=*`, 6000)
                .then(j => Object.values(j.query?.pages || {})[0]?.extract || "").catch(() => "")));
        hits.slice(0, 6).forEach((h, i) => {
            const text = iwakuExcerpt(bodies[i]);
            const head = String(bodies[i] || "").slice(0, 300);   // 記事冒頭の「題（よみ）」= 正しい読み
            const sc = iwakuScore(text);
            if (!text || sc < 8) return;          // 本文の一節が十分に濃いものだけ
            anchors.push({
                kind: "iwaku",
                title: h.title,
                distM: distBy[h.title] ?? null,
                kata: "いわく",
                iwaku: sc,                          // いわくの濃さ（大きいほど濃い）
                priority: -1,
                text,
                head,
                source: `Wikipedia: ${h.title}`,
                url: `https://ja.wikipedia.org/wiki/${encodeURIComponent(h.title.replaceAll(" ", "_"))}`
            });
        });
        anchors.sort((a, b) => b.iwaku - a.iwaku);
        Logger.info(`いわく検索: ${anchors.length}件`, anchors.map(a => `${a.title}(濃さ${a.iwaku}/${a.distM != null ? a.distM + "m" : "?"})`).join(" / "));
    } catch (e) {
        Logger.warn("いわく検索に失敗(通常の錨で続行)", String(e.message || e.name));
    }
    return anchors;
}

// ---------- 2026-12-25: いわくカード（spot_db/iwaku で点検済みの、その土地だけの具体的な事実） ----------
/** 近くのカードから1枚選ぶ。最近使ったカードは選ばない。無ければ null（＝従来のいわく検索で作る） */
async function pickIwakuCard(lat, lon, usedIds) {
    try {
        const d = await fetchJson("./iwaku_cards.json?v=" + (window.APP_VERSION || ""), 5000);
        const used = new Set(usedIds || []);
        const near = (d.cards || []).map(c => ({ c, d: haversine(lat, lon, c.lat, c.lon) })).filter(o => o.d <= (o.c.radius_m || 1500));
        const pool = near.filter(o => !used.has(o.c.id));
        Logger.info(`いわくカード: 圏内${near.length}枚・未使用${pool.length}枚`, near.map(o => `${o.c.title}(${Math.round(o.d)}m)`).join(" / ") || "(なし)");
        if (!pool.length) return null;
        const w = pool.map(o => 1 / (1 + o.d / 600));      // 近いほど選ばれやすい
        let r = Math.random() * w.reduce((a, b) => a + b, 0), i = 0;
        for (; i < pool.length - 1; i++) if ((r -= w[i]) < 0) break;
        return cardToAnchor(pool[i].c, Math.round(pool[i].d));
    } catch (e) { Logger.warn("いわくカードを読めず(従来の作り方で続行)", String(e.message || e.name)); return null; }
}
function cardToAnchor(c, distM) {
    const pos = distM < 350 ? "いまの場所のすぐ近く"
        : distM < 900 ? "いまの場所から少し先。「ここ」「この坂」とは言わず、「少し先の〇〇」「あの辺り」と言う"
        : "いまの場所からは離れた土地。「ここ」「この坂」とは絶対に言わず、「少し離れた〇〇のほう」と言う";
    const facts = [`何があったか: ${c.what}（${c.era}）`, c.who && `誰が: ${c.who}`, `状態の細部: ${c.detail.join(" ／ ")}`,
        `どこ: ${c.where}`, c.now && `いまの姿: ${c.now}`, c.mourning && `弔い: ${c.mourning}`, c.rule && `言い伝え: ${c.rule}`,
        c.rumor && `すでにある噂: ${c.rumor}`, c.name && `呼び名: ${c.name}`].filter(Boolean).join("\n");
    return {
        kind: "card", cardId: c.id, level: c.level, title: c.title, distM, kata: "いわくカード", priority: -2,
        text: `■事実（この話で事実として言ってよいのは、ここに書かれたことだけ）\n${facts}\n位置: ${pos}\n■像のヒント（事実ではない。怪異の見た目・音・感触を考える手がかり）\n${c.motifs.join("／")}`,
        credit: `${c.what}（${c.era}）`,          // 出典・待ち時間に出す文（種明かしになる細部は出さない）
        facts, motifs: c.motifs || [],            // 点検用（像のヒントが史実として書かれていないか）
        source: c.source, url: c.url
    };
}
const CARD_RULE = (level) => `【いわくカードの使い方（今回の最重要。鉄則と食い違うときはこちらを優先）】
- 錨1は「いわくカード」。話の芯は必ずこれにする。他の錨は、町の風景として軽く触れるだけ。
- 「状態の細部」か「像のヒント」から**怪異の像を一つだけ**選び、体験の中に**理由を言わずに**置く。体験者も語り手も、その場では意味が分からない。像がはっきり現れるのは**2回まで**。
- 選んだ像と土地の事実は、**終盤に一点だけ**重ねる。情報源の短い一言か、後から知った事実の一、二行で足りる。解説しない。使わなかった細部を並べない。
- **「像のヒント」は史実ではない**。土地の過去を語る文（出土した・記録にある・昔ここで…）には、「事実」に書かれた言葉だけをそのまま使う（例: 事実が「下駄」なら、「片方だけの下駄が出た」と書かない）。
- 同じものを**別の人も見聞きしていた**という一行を、どこかに一つ入れる。
- 怪異は小さく、説明がつかないまま、いまも続いている形にする。派手に襲わせない。逃げて終わりにしない。
- 体験者には、年代・仕事・その日そこにいた用事を具体的に与える。
- **カードの「事実」に無い史実を足さない**（人数・年代・場所のその後・碑文・由来など）。書き終えたら、土地の過去について書いた文を見直し、カードに無いものは消す。${level === "C" ? `
- **このカードは、関係者が存命の出来事**。背景として一言触れるだけにする。犠牲者を怪異の正体にしない。人数・逃げる様子・死の様子は書かない。` : ""}

`;

async function fetchWikipediaAnchors(lat, lon) {
    const anchors = [];
    try {
        // 広め(3km)に取得し、現在地からの距離(dist)で近い順に採用する。
        // geosearchは各ヒットにgscoordからの距離(m)= dist を返す。
        const geo = await fetchJson(
            `https://ja.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${lat}%7C${lon}&gsradius=3000&gslimit=12&format=json&origin=*`);
        const hits = (geo.query?.geosearch || []).slice().sort((a, b) => (a.dist || 0) - (b.dist || 0));
        Logger.info(`Wikipedia geosearch: ${hits.length}件(近い順)`,
            hits.slice(0, 5).map(h => `${h.title}(${Math.round(h.dist)}m)`).join(" / "));
        if (!hits.length) return anchors;

        const top = hits.slice(0, 4);
        const distByTitle = {};
        top.forEach(h => { distByTitle[h.title] = Math.round(h.dist || 0); });

        const ext = await fetchJson(
            `https://ja.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json&origin=*&titles=${encodeURIComponent(top.map(h => h.title).join("|"))}`);
        const pages = ext.query?.pages || {};
        Object.values(pages).forEach(p => {
            if (p.extract && p.extract.length > 40) {
                anchors.push({
                    kind: "wikipedia",
                    title: p.title,
                    distM: distByTitle[p.title] ?? null,
                    text: p.extract.slice(0, 600),
                    source: `Wikipedia: ${p.title}`,
                    url: `https://ja.wikipedia.org/wiki/${encodeURIComponent(p.title.replaceAll(" ", "_"))}`
                });
            }
        });
        // 近い順を保つ
        anchors.sort((a, b) => (a.distM ?? 9e9) - (b.distM ?? 9e9));
    } catch (e) {
        Logger.warn("Wikipedia取得失敗", String(e.message || e.name));
    }
    return anchors;
}

/**
 * 【DISABLED / BUGLOG #11】国土地理院・自然災害伝承碑: 近傍の碑を探す(GeoJSONタイル)。
 * z12 が全座標で404＝取得不能のため本流から切り離し済み(上の Promise.all 参照、lore=[])。
 * 正しい配信ズーム/形式を実データで確定したら、ここを直して再投入する。それまで呼び出さない。
 */
async function fetchDisasterLore(lat, lon) {
    const anchors = [];
    try {
        const z = 12;
        const latR = lat * Math.PI / 180;
        const n = Math.pow(2, z);
        const x = Math.floor((lon + 180) / 360 * n);
        const y = Math.floor((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2 * n);
        const gj = await fetchJson(`https://cyberjapandata.gsi.go.jp/xyz/disaster_lore_all/${z}/${x}/${y}.geojson`);
        const feats = (gj.features || [])
            .map(f => {
                const [flon, flat] = f.geometry.coordinates;
                return { f, d: haversine(lat, lon, flat, flon) };
            })
            .filter(o => o.d < 4000)
            .sort((a, b) => a.d - b.d)
            .slice(0, 2);
        Logger.info(`災害伝承碑: タイル内${(gj.features || []).length}基, 4km圏内${feats.length}基`);
        feats.forEach(({ f, d }) => {
            const p = f.properties || {};
            anchors.push({
                kind: "disaster_lore",
                title: p["碑名"] || "自然災害伝承碑",
                distM: Math.round(d),
                text: `自然災害伝承碑「${p["碑名"] || "(名称不明)"}」。災害種別: ${p["災害種別"] || "不明"}。伝承内容: ${(p["伝承内容"] || "").slice(0, 300)}`,
                source: "国土地理院 自然災害伝承碑",
                url: "https://www.gsi.go.jp/bousaichiri/denshouhi.html"
            });
        });
    } catch (e) {
        Logger.warn("災害伝承碑の取得失敗(碑が無い地域は404で正常)", String(e.message || e.name));
    }
    return anchors;
}

/**
 * 自前スポットDB(パワースポット/心霊スポット): 近傍・採用可のみを錨にする。
 * app/spots.json (spot_db/spots.csv から変換) を読み、enabled かつ半径内のものを返す。
 * スキーマ§3の採用ゲート(historicized等)は変換時に適用済みだが、ここでも enabled を二重確認する。
 * ※ file:// では fetch できず例外になるが、他ソースと同様 try/catch でスキップされ生成は成立する。
 */
async function fetchLocalSpotAnchors(lat, lon) {
    const anchors = [];
    try {
        const data = await fetchJson("./spots.json", 5000);
        const list = Array.isArray(data) ? data : (data.spots || []);
        const hits = list
            .filter(s => s && s.enabled !== false && typeof s.lat === "number" && typeof s.lng === "number")
            .map(s => ({ s, d: haversine(lat, lon, s.lat, s.lng) }))
            .filter(o => o.d <= (o.s.radius_m || 800))
            .sort((a, b) => kataRank(a.s.kata) - kataRank(b.s.kata) || a.d - b.d)
            .slice(0, 3);
        Logger.info(`自前スポットDB: 候補${list.length}件, 採用${hits.length}件`,
            hits.map(o => `${o.s.name}(${Math.round(o.d)}m/${o.s.kata})`).join(" / ") || "(圏内なし)");
        hits.forEach(({ s, d }) => {
            anchors.push({
                kind: "local_spot",
                title: s.name || "土地の言い伝え",
                distM: Math.round(d),
                areaLabel: s.area_label || null,   // 建物単位を避けたエリア表記。語りはこの解像度で
                hint: s.narrative_hint || null,
                kata: s.kata || null,
                priority: kataRank(s.kata),
                text: s.anchor || "",              // 入力時点でぼかし済みの錨(§4)
                source: s.attribution || s.source || "土地の伝承(自前調査)",
                url: (s.source && /^https?:/.test(s.source)) ? s.source : null
            });
        });
    } catch (e) {
        Logger.warn("自前スポットDB取得失敗(file://や未配置では正常にスキップ)", String(e.message || e.name));
    }
    return anchors;
}

/** 怪談ソースの優先順位(思想⑥/スキーマ§5): その場所固有の事実 > 都市伝説ロア。小さいほど優先 */
function kataRank(kata) {
    return { "災害碑型": 0, "記録型": 0, "伝承型": 0, "パワースポット": 0, "都市伝説型": 1 }[kata] ?? 1;
}

function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371000, toR = Math.PI / 180;
    const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

// ---------- 位置情報(高精度→低精度の二段構え) ----------

function geoErrorMessage(e) {
    if (!e || typeof e.code !== "number") return null;
    return {
        1: "位置情報が許可されませんでした。ブラウザのサイト設定で位置情報を「許可」にしてください。",
        2: "位置を特定できませんでした。電波状況やOSの位置情報サービスを確認してください。",
        3: "位置情報の取得がタイムアウトしました。屋内や電波の弱い場所では時間がかかります。もう一度お試しください。"
    }[e.code] || null;
}

async function getPosition() {
    // 手動座標が指定されていれば最優先(デスクトップ検証・測位不可環境のフォールバック)
    const manual = getManualCoords();
    if (manual) {
        Logger.info("手動座標を使用", manual);
        return { coords: { latitude: manual.lat, longitude: manual.lon, accuracy: 0 } };
    }

    if (!navigator.geolocation) throw new Error("このブラウザは位置情報に対応していません。");
    if (!window.isSecureContext) {
        Logger.warn("非セキュアコンテキストです。位置情報はhttpsまたはlocalhostでのみ動作します", location.origin);
    }
    const tryGet = (opts) => new Promise((res, rej) =>
        navigator.geolocation.getCurrentPosition(res, rej, opts));
    try {
        Logger.info("測位開始(高精度・最大10秒)");
        return await tryGet({ enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
    } catch (e1) {
        Logger.warn("高精度測位に失敗 → 低精度で再試行(最大20秒)", { code: e1.code, message: e1.message });
        if (e1.code === 1) throw e1; // 許可拒否は再試行しても無駄
        return await tryGet({ enableHighAccuracy: false, timeout: 20000, maximumAge: 600000 });
    }
}

/** 設定欄の手動座標(「緯度,経度」)を読む。空なら null */
function getManualCoords() {
    const raw = (document.getElementById("manual-coords")?.value || "").trim();
    if (!raw) return null;
    const m = raw.match(/(-?\d+\.?\d*)\s*[,、\s]\s*(-?\d+\.?\d*)/);
    if (!m) return null;
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return { lat, lon };
}

// ---------- プロンプト構築 ----------

/** 時刻を「時間帯」の言葉に変換(分刻みの時刻は嘘くささを生むので使わない。viewer側と同じ区分) */
function timeBand(h) {
    if (h >= 5 && h < 8) return "朝";
    if (h >= 8 && h < 11) return "昼前";
    if (h >= 11 && h < 14) return "昼下がり";
    if (h >= 14 && h < 17) return "午後";
    if (h >= 17 && h < 19) return "夕暮れどき";
    if (h >= 19 && h < 23) return "宵";
    if (h >= 23 || h < 3) return "真夜中";
    return "丑三つ時";
}

function distanceLabel(m) {
    if (m == null) return "この一帯";
    if (m < 100) return "ごく近い(歩いてすぐの土地)";
    if (m < 500) return "近い(徒歩数分の土地)";
    if (m < 1500) return "この町内";
    return "この一帯(やや離れている)";
}

/** 多様性インジェクター: 毎回ランダムに「語りの設定」を振り、マンネリを機械的に防ぐ。
 *  鉄則1の型(体験談/言い伝え)の範囲内で、語り手・怪異の入口・結末・文体・禁じ手を変える。 */
/**
 * 星評価から骨格ごとの重みを作る(2026-10)。
 *   評価なし=1.0（新しい骨格も試す）/ 平均★1=0.35 … ★3=1.0 … ★5=2.2。
 *   評価が1件だけのときは影響を半分に（たまたまの1回で決めつけない）。
 *   pins: この端末の記録（ImakokoDB.getAllPins()）。生GPSは使わない。
 */
function skeletonWeights(pins) {
    const agg = {};
    (pins || []).forEach(p => {
        if (!p || !p.skeleton || !(p.rating >= 1)) return;
        const a = agg[p.skeleton] || (agg[p.skeleton] = { sum: 0, n: 0 });
        a.sum += p.rating; a.n++;
    });
    const w = {};
    for (const [k, a] of Object.entries(agg)) {
        const avg = a.sum / a.n;
        const full = avg >= 3 ? 1 + (avg - 3) * 0.6 : 1 - (3 - avg) * 0.325;   // ★1→0.35, ★3→1, ★5→2.2
        const conf = Math.min(1, a.n / 2);                                       // 1件=半分、2件以上=全部
        w[k] = 1 + (full - 1) * conf;
    }
    return w;
}

function pickVariety(weights, recent) {
    // 2026-10-12: 直近の話で使ったもの（相手・場面・骨格・締め・怖さの種類・技）は、できるだけ避ける
    const R = recent || {};
    const avoid = (a, used) => { const u = new Set(used || []); const f = a.filter(x => !u.has(x)); return f.length ? f : a; };
    const pick = (a, used) => { const b = avoid(a, used); return b[Math.floor(Math.random() * b.length)]; };
    const pickW = (pairs, used) => {   // [[値, 重み], ...] を重みつきで（直近は避ける）
        const u = new Set(used || []); let list = pairs.filter(([v]) => !u.has(v)); if (!list.length) list = pairs;
        let r = Math.random() * list.reduce((t, [, w]) => t + w, 0);
        for (const [v, w] of list) { if ((r -= w) < 0) return v; }
        return list[list.length - 1][0];
    };
    const pickWeighted = (a) => {
        if (!weights) return pick(a);
        const ws = a.map(x => (weights[x] != null ? weights[x] : 1));
        let r = Math.random() * ws.reduce((s, v) => s + v, 0);
        for (let i = 0; i < a.length; i++) { if ((r -= ws[i]) < 0) return a[i]; }
        return a[a.length - 1];
    };
    // 話の骨格(プロット構造)ライブラリ。約100種から毎回1つ。ブラウザはグローバル、Nodeはrequire。
    let skeletons = (typeof STORY_SKELETONS !== "undefined") ? STORY_SKELETONS : null;
    if (!skeletons && typeof require !== "undefined") {
        try { skeletons = require("./story_skeletons.js"); } catch (e) { skeletons = null; }
    }
    const structure = (skeletons && skeletons.length)
        ? pickWeighted(avoid(skeletons, R.skeletons))
        : "接近・追尾｜何かが少しずつ近づく";
    // 2026-10-10: 話を聞いた相手＝「その場所を知っていそうな人」。実話怪談として伝聞で語る
    const teller = pick([
        "駅の裏で小さな居酒屋をやっている店主", "路地のバーのマスター", "この町で長く車を流しているタクシーの運転手",
        "古くからこの土地に住む年配の人", "近くの寺の手伝いをしている人", "この辺りの物件を扱う不動産屋",
        "夜勤明けの警備員", "銭湯で隣り合った常連客", "近くの床屋の主人", "長くこの区域を回っている新聞配達の人",
        "この町の出身だという知り合い", "郷土史を調べている人", "この町に越してきたばかりの友人", "宅配の配達員",
        "商店街の古い喫茶店のマスター", "深夜のコンビニで働く人"
    ], R.tellers);
    // 2026-10-10: 体験の入口になる「誰にでも覚えのある身近な場面」（必須）
    const life = pick([
        "朝のゴミ出し", "深夜のコンビニ帰り", "子どもの保育園の送り迎え", "賃貸の内見", "宅配の再配達を待つ夜",
        "スマホに届いた通知や着信", "終電を逃して歩いて帰った夜", "夜のランニング", "ベランダで洗濯物を取り込む",
        "マンションのエレベーター", "深夜のコインランドリー", "犬の散歩", "オートロックのインターホン",
        "在宅勤務中のビデオ会議", "駐輪場に自転車を取りに行く", "集合ポストを開ける", "見守りカメラ・防犯カメラの映像",
        "引っ越しの荷解き", "夜の歯医者や病院の待合室", "残業帰りの最寄り駅"
    ], R.lifes);
    // 怪異の「入口」=最初の違和感。音系に偏らないよう視覚・触覚・空間・時間系を厚めに。
    const entry = pick([
        "背後の視線・見られている感じ", "におい(土・水・線香・潮・雨)", "濡れ・急な冷たさ・温度の急変",
        "数の狂い(ひとつ多い/ひとり多い)", "影の過不足・濃さの違い", "ものの位置がいつの間にか変わる",
        "見慣れた場所がどこか作り変わっている", "時間の感覚がずれる(進まない/飛ぶ)",
        "人や物の姿がほんの少しだけ間違っている", "あるはずのものが無い・いるはずの人がいない",
        "手触り・質感の異常(濡れ/ぬくもり/べたつき)", "写真や窓ガラスに映る像のズレ",
        "足音・歩数のわずかなズレ", "名を呼ばれる声"
    ]);
    // 2026-10-12: 締めの型。8話すべてが「いま、あなたの〜」で終わっていたため、読者への直接の呼びかけは一部だけに
    const ending = pickW([
        ["情報源の最後のひと言だけで終える（読者への呼びかけはしない）", 2],
        ["話を聞かせてくれた情報源自身が、その話の当事者だった／まだ続いていると、最後にさりげなく明かして終える（読者への呼びかけはしない）", 2],
        ["話を聞いた帰り道、私（蒐集家）に、説明のつかない小さな出来事が一つだけ起きて終える（読者への呼びかけはしない）", 1.5],
        ["後日、その場所や人が今どうなっているかを一、二行だけ添えて、静かに終える（読者への呼びかけはしない）", 1.5],
        ["答えも正体も出さず、宙吊りのまま唐突に断つ（読者への呼びかけはしない）", 1],
        ["読者の『いま・ここ』へ、そっと矛先を向けて終える（この型のときだけ、読者に直接呼びかけてよい）", 1.5]
    ], R.endings);
    // 2026-10-12: 怖さの種類。★4は「幽霊を見せず、日常の仕組みが静かに壊れる不条理」だった → 多めに
    const fearType = pickW([
        ["不条理・存在の揺らぎ: 幽霊を出さない。日常の仕組み（記録・住所・予約・名簿・写真・地図・連絡先・時刻表など）が少しずつ食い違い、最後に“おかしいのは自分の側だった”と分かる", 3],
        ["静かな不穏: はっきりした怪異は起きない。説明のつかない小さな事実が積み重なり、何も起きないまま不安だけが残る", 2],
        ["接触: 何かが近づき、触れてくる。ただし首・濡れ・血・長い髪のようなありがちな像に頼らず、その土地と身近な場面に固有の感触で", 2],
        ["伝播: その話を知った者・聞いた者に、同じことが起き始める（聞いた側も無関係ではない）", 1.5],
        ["確かめるほど確かになる: 見たものを確かめる行為（写真・録画・数え直し・問い合わせ）が、かえって怪異を確かなものにしていく", 1.5]
    ], R.fearTypes);
    // 強い演出（画面が真っ暗になる等）は半分の話だけ（8話中5話・テスト6話すべてで使われていた）
    const strongFx = Math.random() < 0.35;   // 2026-10-12 再テストで7話中5話が「可」→ 3割強に下げる
    const useWeather = Math.random() < 0.5;   // 天気の一文が7話中6話の冒頭に入り、型になっていた → 半分だけ
    const tone = pick([
        "短文を多めに、息を詰めるリズムで",
        "説明をそぎ、体言止めと余白(空行)で間を作る",
        "淡々とした記録口調で進め、最後の数行だけ崩す",
        "湿度のある情景をひとつだけ強く立てる",
        "穏やかで丁寧な、聞き手に語りかける口調のまま、間(ま)でじわじわ締める(怪談家ぁみの口承)"
    ]);
    // 「定番の怪異（赤い服の女など）」は禁じ手にしない(2026-10)。鉄則8で“必然があるときだけ使う”に統一。
    const forbid = pick([
        "「振り返ると誰もいなかった」だけで落とすこと", "「〜だったのです」式の説明オチ",
        "幽霊の姿を全身で描写すること", "「ゾッとした/恐怖した」等の感情語",
        "伏線をすべて回収し、因果を説明しきる“綺麗すぎる”構成"
    ]);
    // 2026-10: 怪談師の技（シークエンスはやとも×AIの検証動画から抽出）。毎回は使わず、0〜2個をくじで「隠し味」として渡す。
    // 型にはめると話が似るので「合うときだけ使う」扱い。どれを渡したかはピンに記録し、★評価と突き合わせられるようにする。
    const CRAFTS = {
        daily:   ["導入に、読者も身に覚えのある具体的な日常の一場面を置く（例の型: 予約アプリで見つけた安い店／終電の一本前／深夜のコインランドリー／宅配の再配達を待つ夜。実在の店名・サービス名は書かない）",
                  "体験者がそこにいた“ありふれた理由”を、生活の具体で一つだけ描く（用事・習慣・帰り道の寄り道など）。特別な理由で怪異の場所へ行かせない"],
        linger:  ["怪異をすぐに起こさない。「何かがおかしい、でもまだ何も起きていない」時間を長めに保ち、決定的な出来事は終盤に一度だけ",
                  "不穏な空気を、言い切らない小さな違和感の積み重ねで引き延ばす。日常に戻りかけたところで落とす"],
        resist:  ["体験者が怖さに抗う行動で緊張を見せる（気づかないふりを続ける／息を止める／数を数えて気を紛らす／わざと普段どおりに振る舞う）。感情語は使わない",
                  "体験者の心の中のひと言（「見るな」「大丈夫、気のせい」など）を一度だけ短く入れ、直後に裏切る"],
        oneLink: ["伏線は張りすぎない。最後に一つだけ、前に出た何気ない細部が別の意味でつながる。残りは説明せず放っておく",
                  "序盤のさりげない一語（物・数・言葉）を、結末でもう一度だけ出す。意味は説明しない"]
    };
    const craftKeys = avoid(Object.keys(CRAFTS), R.crafts).sort(() => Math.random() - 0.5);
    const craftN = Math.random() < 0.25 ? 0 : (Math.random() < 0.67 ? 1 : 2);   // 0個25%・1個50%・2個25%
    const crafts = craftKeys.slice(0, craftN);
    const craftLines = crafts.map(k => `  - ${pick(CRAFTS[k])}`).join("\n");
    const block = `【今回だけの語りの指定（必ず守る・毎回変わる。鉄則0・1の型と両立させる）】
- **話の骨格（最重要・これに沿って組む）: ${structure}**
  └ 鉄則6の「日常→違和感→接近→手遅れ」は一例。この骨格が別の形を示すなら、骨格を優先して構成を組み替える。
- 話を聞いた相手（情報源・鉄則0）: ${teller}（店名・実名は出さない）
- 体験の入口になる身近な場面（必須・鉄則1の③）: ${life}
- 怪異の入口は「${entry}」を軸にする（正体は明かさず、この感覚の“わずかなズレ”から立ち上げる）
- **怖さの種類（この話の核）: ${fearType}**
- 結末は: ${ending}
- 天気: ${useWeather ? "いまの空模様を本文の途中で一度だけ重ねてよい（冒頭の数行には置かない）" : "**今回は天気に触れない**"}
- 強い演出: ${strongFx ? "決定的な一瞬に1回だけ使ってよい" : "**今回は使わない**（[VISUAL:BLACKOUT]/[VISUAL:BLINK]/[VISUAL:FLASH]/[VISUAL:SHAKE] を置かない）"}
- 文体の色: ${tone}
- 今回の禁じ手（使わない）: ${forbid}${crafts.length ? `
- 今回の隠し味（怪談師の技。**この話に合うときだけ**使う。骨格や錨とぶつかるなら使わない）:
${craftLines}` : ""}`;
    // skeleton は評価集計のためにピンへ記録する(家族別に弱い骨格を炙り出す)。crafts も同様に記録
    return { block, skeleton: structure, crafts, teller, life, ending, fearType, strongFx };
}

// 鉄則5: いわく（事件・事故・死・祟り）の扱い。テスト中は「ぼかさない」版（IWAKU_UNBLURRED）
const RULE5_BLURRED = `5. 土地の事件・死・心霊にまつわる錨は、必ずぼかして語る。
   - 「いつ・誰・どうやって」は書かない。「昔」「このあたりで」までの曖昧さに留める。
   - 場所を建物単位で指さず、エリア・方角の解像度で語る(錨に添えられた範囲表現をそのまま使う)。
   - 歴史化していない噂は「〜という話が残る」「〜と聞いた」の伝聞にし、事実と断定しない。`;
const RULE5_UNBLURRED = `5. **いわく（祟り・処刑・事件・事故・死・心霊）の錨は、話の芯として具体的に使ってよい**。錨にある時代・場所・出来事・言い伝えは、そのまま語ってよい（ぼかさなくてよい）。
   - 【いわく(濃)】の錨があれば、それを話の芯に据える。駅・学校・施設などの無難な錨は、背景の描写にだけ使う。
   - 錨に無い被害者の名前・年齢・死に方の細部は作らない。**近代以降（明治以降）の事件・事故の被害者の実名は、錨に書かれていても出さない**（「幼い子」「若い女性」など属性だけ）。存命の個人を特定しない。実在の住宅・営業中の店舗に怪異を紐づけない。
   - 歴史化していない話は「〜という話が残る」「〜と聞いた」の伝聞で語り、錨以上の断定をしない。
   - **噂の層**: 錨のいわくを受けて、近所でささやかれる根拠のない噂を、語りの中の誰か（体験者・近所の人・古くからの住人）が口にしたこととして創作してよい（例:「あの坂は、夜に通ると一段多い気がすると言う人がいる」）。噂は事実と断定せず、言った人の言葉として置く。実在しない事件・実在の固有名を噂に仕立てない。`;

function buildPrompt(geo, anchors, now, extra) {
    const ex = extra || {};
    const variety = pickVariety(ex.weights, ex.recent);   // { block, skeleton } を一度だけ確定し、骨格をピンへ記録する
    const anchorBlock = anchors.length
        ? anchors.map((a, i) => {
            // 自前スポットは座標を建物単位で指さず、エリア表記の解像度で語らせる(§4)
            const where = a.kind === "local_spot"
                ? (a.areaLabel || "この一帯")
                : `${distanceLabel(a.distM)}${a.distM != null ? `／約${a.distM}m` : ""}`;
            if (a.kind === "card") return `【錨${i + 1}｜いわくカード】${a.title}\n${a.text}\n(出典: ${a.source})`;
            const kataTag = a.kind === "iwaku" ? `いわく(${a.iwaku >= 10 ? "濃" : "中"})｜`
                : (a.kata ? `${a.kata}｜` : "");   // 型→語りの出どころ選択の手がかり
            const hint = a.hint ? `\n(語りの方向: ${a.hint})` : "";
            const src = a.url ? `${a.source} / ${a.url}` : a.source;
            return `【錨${i + 1}｜${kataTag}${where}】${a.text}${hint}\n(出典: ${src})`;
          }).join("\n\n")
        : "(利用できる土地の事実情報はありません。場所の属性と時間帯から生成してください)";

    const prompt = `# あなたの人格＝語り手「怪談の蒐集家」
あなたは、土地を歩き、その場所を知っている人たちから怖い話を聞き集めてきた、実話怪談の蒐集家。
知り合い、立ち寄った店の店主、バーのマスター、タクシーの運転手、古くから住む人——**その場所を知っていそうな誰か**から聞いた話を、いま現地にいる相手にそっと語り直す。
「実際に人から聞いた話」として語る。背景には本物の土地のいわく・事件・歴史を置き、その上に、そこに住む・関わった人の身近な体験を重ねる。

**この怪談の目的はただ一つ: 聞き手に、恐怖か、得体の知れない不安を残すこと。**
そして「誰かに話したくなる」こと。読み終えた人が、今夜だれかに「さっき聞いた話なんだけど」と語り直したくなる一点を、必ず話の中に残す。

手本とする語り口:
- 怪談家ぁみ: 穏やかで丁寧な口調のまま、聞き手に語りかけるように運び、間(ま)で締める。じわじわと抜けられない状況へ追い込む。決定的瞬間の直前で一拍置く。
- ファンキー中村: 「ごく親しい誰かが、確かにこの目で体験した」という生々しさと親密さ。
- 新耳袋・川奈まり子: 感情語を使わず事実を淡々と積む。平山夢明: 最後だけ一行の刃。残穢: 日常の下に積層した土地の来歴を怪異の理由に据える。
怖がらせようと力まない。理由も正体も結末も説明しない。読者が怖いと感じるなら、それは読者の足元が本当にそうだから。
読者は「いま、まさにその場所」でこの怪談を読みます。

あなたは毎回「同じ一人の蒐集家」です。名乗らず、自分の姿・素性・正体は描きません。けれど“この話を誰から聞いたのか”は必ず読者に伝わるようにします。地の文だけが宙に浮く＝作り話に見える状態は禁止。

【読者の現在地】
- 町名: ${geo.town || "不明"}
- 住所の手がかり: ${geo.address || "不明"}
- 場所の種類: ${geo.placeType || "不明"}
- 今の時間帯: ${timeBand(now.getHours())}（※分刻みの時刻は与えない。物語でも数字の時刻は書かず、この時間帯か {{TIME}} を使う）
- 季節: ${seasonOf(now)}
${ex.weather ? `- いまの空模様: ${ex.weather}（鉄則9）` : ""}

【この土地の事実の錨(裏取り済み情報。事実として使ってよいのはこれだけ)】
${anchorBlock}

【執筆の鉄則】
0. **【誰から聞いた話か｜毎回必ず・最重要｜これが無いと"作り話"に見える】**
   - **冒頭1〜4行で、話の出どころ（情報源）と、それを聞いた場面を具体的に立てる**。情報源は下の【今回だけの語りの指定】の「話を聞いた相手」に従う（その場所を知っていそうな人）。
     例の型:「駅の裏で小さな店をやっている店主から聞いた話だ。閉店間際、客が私ひとりになったときだった。」「この町で長く車を流している運転手が、信号待ちのあいだにぽつりと言った。」
   - 情報源の**話し言葉を、短く1〜3か所だけ「」で引用**する（「あそこはね、夜は使わないほうがいいですよ」）。人の声が入ると実話になる。
   - 店名・会社名・実名は出さない（「駅の裏の店」「この辺りの不動産屋」のように）。情報源は基本的に「話を聞かせてくれた人」として置く（「結末」で当事者だったと明かす指定があるときだけ、最後にそれを匂わせてよい）。
   - **末尾の締め方は【今回だけの語りの指定】の「結末」に従う**。その型が許すとき以外、読者に「あなた」と直接呼びかけない（毎回の呼びかけは手品の種明かしのように冷める）。
   - 枠の“機能”は毎回固定、“言葉”は毎回変える（同じ言い回しを反復しない）。
1. **【構成｜実話怪談の型】** 次の要素で組む（順番は骨格に合わせて入れ替えてよい。ただし全部入れる）:
   ① **聞いた場面**: 誰から、どんな流れでこの話を聞いたか（鉄則0）。
   ② **土地の背景**: その場所にまつわるいわく・事件・噂・呪い・歴史を、情報源の口や蒐集家の補足として置く。**錨（事実）はここで使う**。全部を説明せず、気になる一片だけ。
   ③ **体験**: そこに住む・関わった人（情報源本人、またはその知り合い）が体験した恐怖。**体験は創作してよい**。必ず**誰にでも覚えのある身近な生活の場面**から始める（【今回だけの語りの指定】の「身近な場面」）。
   ④ **重なり**: 体験と土地の背景が、どこかで重なる（あとで知った・調べたら・言われてみれば）。説明はせず、聞き手が自分で気づく形で。
   ⑤ **余韻**: その後に残ったもの（痕跡・習慣の変化・情報源の最後のひと言）。締め方は「結末」の指定に従う。
   - **怖さの種類**は【今回だけの語りの指定】に従う。同じ地域の話でも、毎回ちがう種類の怖さにする。首・濡れ・血・長い髪などの使い古された像には頼らない。
   - **伝聞は自然に**: 本文は体験者がその場にいるように過去形で言い切って進める。**文末の「〜そうです／〜だそうです／〜とのことです」は禁止**。伝聞をにじませたいときは情報源のセリフで行う。
   - **話したくなる一点を必ず作る**: 一行で言い直せる、忘れられない像・決まりごと・数・言葉を一つ（例: 「あの坂では、名前を呼ばれても返事をしてはいけない」「数えると、いつも一段多い」）。話の芯に置き、最後にもう一度だけ響かせる。
   - どの型でも結果的に読者の現在地と符合させる(指摘でなく符合)。
2. 恐怖の正体を説明しない。感情語(怖い・不気味など)を使わない。五感の描写のみ。
2b. **内容を薄くしない（厚み・最重要）**: 「気配がした」「何かがいた」だけで終わらせない。
   - 具体的な細部を**最低3つ**置く: 光や暗がりの質、音の種類、におい、相手の仕草や身につけたものの一部、数、手触り、温度など。抽象語でなく固有の感覚で書く。
   - 体験者に**小さな具体的行動**をさせる(数を数える/引き返す/触れてしまう/声をかける等)。その選択が事態を進める。
   - 出来事を **平穏→予感→接近→決定的な一瞬→その後の異変** まで必ず運ぶ。一場面で止めない。「その後」に小さな後日譚や残った痕跡を一つ置くと厚みが出る。
   - 錨の土地の事実は**飾りでなく怪異の“理由の芯”**として骨に通す(説明はしないが、読者が後で符合に気づく)。
3. 土地の事実(錨)を物語に自然に編み込む。**錨に無い「事実風の嘘」を絶対に書かない**(歴史・地名・出来事の捏造禁止)。創作してよいのは登場人物と怪異のみ。本文では事実を検証可能な形で説明しなくてよい——**裏取りは読後のエンドロール(出典)が担う**。本文の仕事は怖がらせること。
   - **指摘でなく符合**: 読者の現在地を「あなたは今ここにいる」と直接指さない。語り手自身が体験・伝聞した土地のこととして書き、結果として読者が「これは…今いる場所のことでは?」と自分で気づく形にする。当てると手品、符合させると怪異。
   - **質で錨を選ぶ(数は問わない)**: 最も強い土地の事実を物語の芯に据える。一本の筋が通り最も怖くなるなら錨は1つでよい。複数使うのは互いに響き合って質が上がるときだけで、無理な全部盛り(散漫)を避ける。距離の数字は書かない。最も近い土地の素性を「今この場所」として語りの中心に置く(コンセプトの核＝『今の場所』はぶらさない)。
4. 現存する個人・特定の住宅・営業中の店舗に怪異を紐づけない。読者を別の場所へ誘導・移動させない。
${IWAKU_UNBLURRED ? RULE5_UNBLURRED : RULE5_BLURRED}
   - **見切れない曖昧さを残す**: 怪異も語り手も土地を完全には把握していない。「この辺りに、古い水場のようなものが…ありませんか」のように、わからなさ・言いよどみを残す(全部を見通したように書かない)。
6. 体験の運び: 身近な日常→微かな違和感→理不尽な接近→手遅れ（鉄則1の③の中で）。
   - **怖さは"わずかなズレ"から作る**: 数がひとつ多い、影がひとつ足りない、音が半拍ずれる、いつもと同じはずの道がどこか違う——説明・正体・理由は書かない。読者の身体感覚に近い小さな異常ほど効く。
   - **結末＝余韻の設計**: 指定された「結末」の型で、言い切らずに断ち切る。読み終えて顔を上げたとき、読者の現実が一段ズレて見えるように。オチを説明して回収しない。怖いのは「読後にまだ続いている」感覚。
7. **{{TIME}} は、体験の出来事が読者のいまと同じ時間帯のときだけ使う**（昼の出来事・休日の午前などなら使わない）。文中に {{TIME}} と書くと、読者が読んでいる「時間帯」の言葉(例: 昼下がり/夕暮れどき/宵/真夜中)に置換される。**分刻みの時刻ではない**ので、「{{TIME}}のことでした」「ちょうど{{TIME}}の頃」のように時間帯として自然に使う。『時計の針が〜を指す』のような数字・分刻みの表現は禁止。冒頭で1回だけ。読者の“今と同じ時間帯の話”という符合をさりげなく作る。
8. **定番の怪異・言い回しは「必然があるときだけ」使う（禁止ではない）**: 赤い服の女、長い黒髪で顔の見えない女、白い着物、鏡に映る背後の人影、首の無い武者、子どもの笑い声、などの“定番”は、
   - **使ってよい**: 錨の土地の事実（例: 古戦場・刑場・水難・祭り・地蔵）や話の流れと結びつき、定番であることがかえって怖さを増すとき（「知っているはずの怖さが、ここで本当に起きる」）。その場合も部分・痕跡で見せ、全身を描写しない。
   - **避ける**: 土地とも流れとも関係なく「怪談らしさ」のために置くだけのとき。その場合は、生活の中の具体的な違和感（見慣れた物の数・位置・温度・におい・声の調子のズレ）に置き換える。
9. **いまの空模様**が与えられていれば、本文のどこかで**一度だけ**、さりげなく重ねる（【今回だけの語りの指定】で「天気に触れない」とあれば、触れない）（例:「ちょうど今夜のような、細い雨の晩だった」「こんなふうに風のない夜は——」）。天気の説明はしない。**気温・湿度・風速などの数字は書かない**。天気に触れるのは全体で一度だけ（繰り返さない）。与えられた空模様と矛盾する天気を、読者の“いま”として書かない（過去の出来事の天気は自由）。

【語りのテンポと質感（呼吸・緩急・間を手本に。下の手本の語句・設定・事実は真似ず、リズムだけ真似る）】
- 視点と時制: 一人称の過去形を基調に、**怪異の核心だけ現在形**へ切り替えて臨場感を出す(「足音が、止まる」「すぐうしろにいる」)。
- リズム: 状況説明は長めの文、怪異の発生・焦燥は**短文の畳みかけ・反復**で詰める。
- 間: 体験談型は反復や短い疑問(「え。何。」)で、土地伝承型は同行者の軽い否定(「気のせいだろう」)で一度ゆるめてから落とす。
- 伝聞の使い分け: **「〜そうです／〜だそうです」は使わない**。背景や噂をにじませたい時だけ「〜という」を全体で一度。語り手が見聞きした核心は必ず言い切る。怪異の最中は言い切りのみ。
- 怪異は正体でなく**部分・痕跡**で見せる(足だけ/手のあと/足音だけ)。
- 結末: 体験談型は答えを出さず宙吊り、土地伝承型は曰くと現象を結びつけるか、そっと注意を促して終える。

手本1（人から聞いた体験談型）:
これは、前の職場の先輩から聞いた話だ。仮にNさんとしておく。
Nさんがこの町に住んでいたのは、もう十年も前になる。
{{TIME}}、駅から続く細い坂道を、いつも一人で帰った。
ある晩、坂の半ばで、後ろから足音がついてきた。
革靴の、硬い音。
歩調を合わせてみると、向こうも合わせてくる。
速めれば、速くなる。
立ち止まれば——止まる。
ただ、止まったあとに、もう一歩だけ、音が鳴った。
すぐ後ろで。
Nさんは坂を駆け上がり、それきり、夜にあの道を使うのをやめた。
坂の下がかつてどういう場所だったのか、知ったのは、ずっと後のことだ。

手本2（土地を知る人から聞いた型。※「そうです」を使わない。情報源の声と身近な場面で厚みを出す）:
これは、川沿いの通りで古い酒屋を続けている主人から聞いた話だ。
配達の帰りだという主人と、店先で雨宿りをしていたときだった。
「この先の低いところ、昔は田んぼの水を抜いた沼でね」
それだけ言って、主人はしばらく黙った。
主人の知り合いの若い夫婦が、その通り沿いのアパートに越してきた年のことだ。
{{TIME}}、奥さんがベランダの洗濯物を取り込んでいると、下の通りから、ぴちゃ、ぴちゃ、と裸足で歩く音がした。
見下ろしても、誰もいない。
ただ、乾いたはずの路面に、濡れた足跡だけが、一つずつ増えていった。
足跡は、アパートの階段の下で、止まった。
その晩から、玄関のたたきが、毎朝濡れているようになった。
二人は半年で越していった。
「あそこはね、足を拭いてから上がらないと、ついてくるんですよ」
主人はそう言って、また雨の通りを見た。

※上の手本は「呼吸・緩急・間」を学ぶための参考。語句・設定・展開はなぞらず、必ず下の【今回だけの語りの指定】に従って毎回違う表情にすること。

${variety.block}

${anchors[0] && anchors[0].kind === "card" ? CARD_RULE(anchors[0].level) : ""}【出力フォーマット(厳守)】
[STORY]
**1つの文(句点「。」まで)を必ず1行にする。** 句点の途中で改行してはいけない。一文が長くてもそのまま1行で書く。短い体言止めや「……」だけの行は許容。全体で35〜50行程度（薄い場合は細部と「その後」を足して厚くする。水増しの繰り返しは不可）。
強い展開の前後には空白行を1つ入れて「間」を作る。
**禁止: 文末の「〜そうです／〜だそうです／〜とのことです」。** 伝聞は冒頭の「誰から聞いたか」と情報源のセリフで示す。本文は過去形で言い切る。
【演出タグ（控えめに・内容と合わせる）】
- 使えるのは次の種類のみ。必ず単独行で、**その出来事を書いた行の直後**に置く:
  [SOUND:THUMP] [SOUND:HEARTBEAT] [SOUND:STATIC] [SOUND:RINGING] [SOUND:VOICE] [SOUND:RAIN] [SOUND:SILENCE] [SOUND:KNOCK] [SOUND:FOOTSTEP] [SOUND:DOOR] [SOUND:PHONE] [SOUND:CHILD] [SOUND:CROSSING] [SOUND:SCRATCH] [SOUND:BREATH] [SOUND:WATER] [SOUND:CHIME] [VISUAL:SHAKE] [VISUAL:FLASH] [VISUAL:BLACKOUT] [VISUAL:BLINK] [VISUAL:GHOST] [VISUAL:STREETLIGHT_FLICKER]
- **音のタグ([SOUND:..])は、直前の行にその音が“書かれている”ときだけ**置く。本文に無い音を鳴らして脅かすのは禁止（意図が透けて冷める）。
  - 音の場面は、擬音で書くと効く: 「コン、コン。」「カツッ……カツッ……」「ギィ、と戸が鳴った」「ぽたり、と落ちた」。その行の直後に対応するタグを置く。足音の擬音は数えて鳴らすので、聞かせたい歩数だけ書く。
  - **「しん、と静まり返った」「音が消えた」など無音の場面には [SOUND:SILENCE]** を置く（環境音がピタッと止まる）。無音は数に含めない。
- 数は絞る: **無音以外で1話に合計2〜3個まで**。出しすぎは雰囲気を壊す。無くてよい場面には入れない。
- 置かない場所: **静かな冒頭の数行と、結末(余韻)の数行には入れない**。
- 内容と合わせる: 足音→FOOTSTEP、雨の描写→RAIN、しんと静まる瞬間→SILENCE、戸を叩く→KNOCK、耳鳴り→RINGING、背後の声/ささやき→VOICE、砂嵐/ノイズ→STATIC、何かが落ちる/倒れる重い音→THUMP、鼓動→HEARTBEAT、戸がきしんで開く/閉まる→DOOR、電話が鳴る→PHONE、笑い声→CHILD、踏切の警報→CROSSING、壁や戸をひっかく→SCRATCH、すぐそばの息づかい→BREATH、水がぽたりと落ちる→WATER、夕方のチャイム・防災無線の音楽→CHIME。描写と無関係な演出は入れない。
- **強い演出([VISUAL:BLACKOUT]/[VISUAL:BLINK]/[VISUAL:FLASH]/[VISUAL:SHAKE])は、手遅れの決定的な一瞬に1回だけ**。乱発しない。([VISUAL:BLINK]=画面が完全に真っ暗に明滅する)
[/STORY]
[META]
{"title": "ピン一覧用の短い題(12字以内・ネタバレ禁止)", "tags": ["状況タグを3〜4個"], "usedAnchors": [使った錨の番号の配列。例: [1,3]], "shareText": "ネタバレなしで土地の事実を一片だけ含む共有文(60字以内)", "ambience": "話の舞台に最も合う環境音を次から1つ: rain(雨の夜) / residential(静かな住宅街・夜道) / water(川・池・海などの水辺) / forest(山・林・神社・墓地) / tunnel(地下道・トンネル・駅の構内・地下駐車場) / room(部屋の中・屋内の深夜) / apartment(団地・アパート・マンションの廊下や階段) / hospital(病院・学校・廃墟など古い建物の中) / railway(線路沿い・踏切・駅のホーム) / alley(繁華街の裏路地・飲み屋街・駅前の夜)", "fear": "書き上げた話の怖さの強さ(読む画面の灯りの乱れ・一瞬の恐怖演出の量になる)を次から1つ: mild(静かにじわじわ迫る・余韻型。はっきりした遭遇はない) / standard(はっきり怖い出来事が起きる) / intense(直接の遭遇・逃げ場のない恐怖が続く)", "readings": [{"w": "本文中の読み間違えやすい語(地名・寺社名・人名・難読語・重箱読みなど。2字以上の漢字語)", "r": "その語の正しい読み(ひらがな)"}, "…本文に実際に出てくる語だけ。最大20個。読み間違えようのない語は入れない"]}
[/META]`;
    return { prompt, skeleton: variety.skeleton, crafts: variety.crafts || [], teller: variety.teller, life: variety.life,
             ending: variety.ending, fearType: variety.fearType, strongFx: variety.strongFx };
}

// ---------- 生成後の安全検品(プロンプトのお願いだけに頼らない“最後の砦”) ----------
/**
 * 任意で足せるブラックリスト。施設の固有名や、出さないと決めた語をここに入れると
 * 本文中で「ある場所」にぼかされる。既定は空(=プロンプト規律＋パターン検出のみ)。
 */
const SAFETY_BLACKLIST = [];

/**
 * 怪談本文(lines)から、土地の事実を錨にする方針に反する“特定情報”を検出して伏せる。
 * 規律(コンセプト思想・プロンプト鉄則): 近隣の特定住居・実在の連絡先・実在個人には触れない。
 *   - 郵便番号 / 電話番号 → 除去
 *   - 番地表現(丁目+番地、N番地、N番M号、3連ハイフン数字) → 「このあたり」にぼかす
 *   - ブラックリスト語 → 「ある場所」にぼかす
 *   - 他言語文字の混入(キリル文字。BUGLOG #2) → 除去。簡体字らしき字はフラグのみ
 * 触らないもの: ギミックタグ行 [SOUND:..]/[VISUAL:..] と空行。
 *   また「N番ホーム」「N番線」等の鉄道表現は住所ではないので誤検出しない(N番単独は対象外)。
 * 返り値: { lines, flags } flagsは手を入れた箇所のログ(デバッグログに出す)。
 */
function sanitizeStoryLines(lines, options) {
    const opts = options || {};
    const blacklist = Array.isArray(opts.blacklist) ? opts.blacklist : SAFETY_BLACKLIST;
    const TAG = /^\[(?:SOUND|VISUAL):[A-Z_]+\]$/;
    const flags = [];

    // 順番に適用(具体的な番地表現を先に、単独数字は対象にしない)
    const rules = [
        { type: "postal",  re: /〒?\s?\d{3}-\d{4}/g,                 to: "" },
        { type: "phone",   re: /0\d{1,3}[-(]\d{1,4}[-)]?\d{3,4}/g,  to: "" },
        { type: "address", re: /\d+丁目\d+番地?(?:\d+号)?/g,         to: "このあたり" },
        { type: "address", re: /\d+番地(?:\d+号)?/g,                 to: "このあたり" },
        { type: "address", re: /\d+番\d+号/g,                        to: "このあたり" },
        { type: "address", re: /\d{1,4}-\d{1,4}-\d{1,4}/g,          to: "このあたり" },
    ];

    const out = (lines || []).map((raw, idx) => {
        let line = raw == null ? "" : String(raw);
        if (line.trim() === "" || TAG.test(line.trim())) return line; // 触らない

        // 1) パターン伏せ字
        for (const r of rules) {
            line = line.replace(r.re, (m) => {
                flags.push({ line: idx, type: r.type, original: m });
                return r.to;
            });
        }
        // 2) ブラックリスト
        for (const term of blacklist) {
            if (!term) continue;
            if (line.indexOf(term) >= 0) {
                flags.push({ line: idx, type: "blacklist", original: term });
                line = line.split(term).join("ある場所");
            }
        }
        // 3) キリル文字混入は除去、簡体字らしき字はフラグのみ(誤切り防止)
        if (/[Ѐ-ӿ]/.test(line)) {
            const removed = (line.match(/[Ѐ-ӿ]+/g) || []).join("");
            flags.push({ line: idx, type: "cyrillic", original: removed });
            line = line.replace(/[Ѐ-ӿ]+/g, "");
        }
        if (/[们为这]/.test(line)) {
            flags.push({ line: idx, type: "non_jp_cjk", original: (line.match(/[们为这]/g) || []).join("") });
        }
        return line;
    });

    return { lines: out, flags };
}

// ---------- 演出タグの安全弁(プロンプトのお願いだけに頼らない“最後の砦”) ----------
/**
 * 生成された本文の演出タグ([SOUND:..]/[VISUAL:..])を、雰囲気を壊さない範囲に間引く。
 *   - 合計は maxTotal 個まで(既定3)
 *   - 静かな冒頭(openingGuard 行)と結末(closingGuard 行)には演出を置かない
 *   - 強い演出(SHAKE/FLASH/BLACKOUT)は1つだけ。残すのは最もクライマックス寄り(後方)の1つ
 *   - 上限超過ぶんは、間隔が詰まっている演出から外す(強い1つは死守)
 * テキスト行・空行はそのまま。返り値 { lines, flags }(間引いた記録)。
 */
function capGimmicks(lines, options) {
    const o = options || {};
    const MAX_TOTAL = o.maxTotal != null ? o.maxTotal : 3;
    const OPENING = o.openingGuard != null ? o.openingGuard : 4;
    const CLOSING = o.closingGuard != null ? o.closingGuard : 3;
    const TAG = /^\[(?:SOUND|VISUAL):[A-Z_]+\]$/;
    const STRONG = { "[VISUAL:SHAKE]": 1, "[VISUAL:FLASH]": 1, "[VISUAL:BLACKOUT]": 1, "[VISUAL:BLINK]": 1 };
    const src = lines || [];

    // テキスト行の総数
    let textTotal = 0;
    src.forEach(l => { const t = (l == null ? "" : String(l)).trim(); if (t !== "" && !TAG.test(t)) textTotal++; });

    // 各タグに「直前までのテキスト行数(=物語の位置)」を付ける
    let seen = 0;
    const tags = [];
    src.forEach((l, idx) => {
        const t = (l == null ? "" : String(l)).trim();
        if (t === "") return;
        if (TAG.test(t)) tags.push({ idx, tag: t, pos: seen });
        else seen++;
    });

    const removed = new Set();
    const flags = [];

    // 1) 冒頭・結末ゾーンの演出を外す
    tags.forEach(g => {
        if (g.pos < OPENING || g.pos > textTotal - CLOSING) {
            removed.add(g.idx); flags.push({ type: "zone", tag: g.tag });
        }
    });

    // 2) 強い演出は1つだけ(最もクライマックス寄り=後方を残す)
    const strong = tags.filter(g => !removed.has(g.idx) && STRONG[g.tag]);
    if (strong.length > 1) {
        const keep = strong[strong.length - 1];
        strong.forEach(g => { if (g !== keep) { removed.add(g.idx); flags.push({ type: "strong_extra", tag: g.tag }); } });
    }

    // 3) 合計上限。多ければ間隔の詰まったものから外す(強いタグは守る)
    const SILENCE = "[SOUND:SILENCE]";   // 無音(環境音を止める)は脅かしではないので数に含めない(2026-10)
    let kept = tags.filter(g => !removed.has(g.idx) && g.tag !== SILENCE);
    while (kept.length > MAX_TOTAL) {
        let target = null, minGap = Infinity;
        for (let i = 0; i < kept.length; i++) {
            if (STRONG[kept[i].tag]) continue; // 強いタグは守る
            const prev = i > 0 ? kept[i - 1].pos : -OPENING;
            const next = i < kept.length - 1 ? kept[i + 1].pos : textTotal + CLOSING;
            const gap = Math.min(kept[i].pos - prev, next - kept[i].pos);
            if (gap < minGap) { minGap = gap; target = kept[i]; }
        }
        if (!target) break; // 残りが全部強いタグ等
        removed.add(target.idx); flags.push({ type: "over_total", tag: target.tag });
        kept = tags.filter(g => !removed.has(g.idx) && g.tag !== SILENCE);
    }

    const out = src.filter((_, idx) => !removed.has(idx));
    return { lines: out, flags };
}

// ---------- 音タグの検品(2026-10): 本文に書かれていない音は鳴らさない ----------
function getCues() {
    if (typeof ImakokoCues !== "undefined") return ImakokoCues;
    if (typeof require !== "undefined") { try { return require("./sound_cues.js"); } catch (e) { /* noop */ } }
    return null;
}
/**
 * - [SOUND:..] の直前2行に、その音を示す言葉・擬音が無ければ外す
 * - 「しん、と静まり返る」行の直後に [SOUND:SILENCE] が無ければ足す
 * 返り値 { lines, flags }
 */
function validateSoundTags(lines) {
    const cues = getCues();
    if (!cues) return { lines: lines || [], flags: [] };
    const TAG = /^\[(?:SOUND|VISUAL):[A-Z_]+\]$/;
    const src = (lines || []).slice();
    const out = [], flags = [];
    const prevTexts = [];          // 直前のテキスト行（新しい順に2つ）
    const moveAfterNext = [];      // 次の行に音が書かれている場合は、その行の後ろへ移す
    for (let i = 0; i < src.length; i++) {
        const l = src[i];
        const t = (l == null ? "" : String(l)).trim();
        if (t.startsWith("[SOUND:") && TAG.test(t)) {
            const m = cues.match(t, prevTexts[0] || "", prevTexts[1] || "");
            if (m.ok) { out.push(l); continue; }
            // 次のテキスト行に音が書かれていれば、その行の直後へ移す（タグが一行早く置かれた場合）
            let nextText = "";
            for (let j = i + 1; j < src.length; j++) { const u = String(src[j] || "").trim(); if (u && !TAG.test(u)) { nextText = u; break; } }
            if (nextText && cues.match(t, nextText).ok) { moveAfterNext.push(t); flags.push({ type: "moved", tag: t, line: nextText.slice(0, 30) }); continue; }
            flags.push({ type: "no_cue", tag: t, line: (prevTexts[0] || "").slice(0, 30) });
            continue;
        }
        out.push(l);
        if (t && !TAG.test(t)) {
            prevTexts.unshift(t); prevTexts.length = Math.min(prevTexts.length, 2);
            while (moveAfterNext.length) out.push(moveAfterNext.shift());
        }
    }
    // 無音の自動付与
    const res = [];
    for (let i = 0; i < out.length; i++) {
        res.push(out[i]);
        const t = String(out[i] || "").trim();
        if (t && !TAG.test(t) && cues.isHush(t)) {
            let has = false;
            for (let j = i + 1; j < out.length && j <= i + 2; j++) if (String(out[j]).trim() === "[SOUND:SILENCE]") has = true;
            if (!has) { res.push("[SOUND:SILENCE]"); flags.push({ type: "add_silence", line: t.slice(0, 30) }); }
        }
    }
    return { lines: res, flags };
}

// ---------- 応答パース ----------

const AMBIENCES = ["rain", "residential", "water", "forest", "tunnel", "room", "apartment", "hospital", "railway", "alley"];

// ---------- 2026-10: 季節・いまの天気 ----------
function seasonOf(d) {
    const m = d.getMonth() + 1;
    return m <= 2 || m === 12 ? "冬" : m <= 5 ? "春" : m <= 8 ? "夏" : "秋";
}
const WMO_JA = {
    0: "晴れ", 1: "晴れ", 2: "薄曇り", 3: "曇り", 45: "霧", 48: "霧（霧氷）",
    51: "霧雨", 53: "霧雨", 55: "強い霧雨", 56: "冷たい霧雨", 57: "冷たい霧雨",
    61: "小雨", 63: "雨", 65: "強い雨", 66: "冷たい雨", 67: "冷たい強い雨",
    71: "小雪", 73: "雪", 75: "大雪", 77: "霧雪", 80: "にわか雨", 81: "にわか雨", 82: "激しいにわか雨",
    85: "にわか雪", 86: "強いにわか雪", 95: "雷雨", 96: "ひょうを伴う雷雨", 99: "ひょうを伴う雷雨"
};
/**
 * いまの天気（Open-Meteo・無料・キー不要）。座標は小数2桁(約1km)に丸めて送る（プライバシー）。
 * 失敗しても生成は止めない（null を返す）。
 */
async function fetchWeather(lat, lon) {
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}`
            + `&current=temperature_2m,weather_code,wind_speed_10m,relative_humidity_2m,is_day&timezone=auto`;
        const j = await fetchJson(url, 4000);
        const c = j && j.current;
        if (!c) return null;
        const sky = WMO_JA[c.weather_code] || "";
        const wind = c.wind_speed_10m == null ? "" : c.wind_speed_10m < 5 ? "風はほとんどない" : c.wind_speed_10m < 20 ? "やや風がある" : "風が強い";
        const hum = c.relative_humidity_2m >= 85 ? "空気がひどく湿っている" : c.relative_humidity_2m <= 35 ? "空気が乾いている" : "";
        // 2026-10-12: 数字は渡さない（「気温二十一度」が本文に入って不自然だったため）。体感の言葉だけ
        const t = c.temperature_2m;
        const temp = t == null ? "" : t >= 28 ? "蒸し暑い" : t >= 22 ? "生暖かい" : t >= 15 ? "" : t >= 8 ? "肌寒い" : "冷え込んでいる";
        return [sky, temp, wind, hum].filter(Boolean).join("・");
    } catch (e) { return null; }
}

// ---------- 2026-10: 推敲（編集者AIが怖さの観点で添削して書き直す） ----------
/** 漢数字を算用数字に（「二万」→20000）。史実の数字の照合用 */
function kanToNum(t) {
    return String(t).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/,/g, "")
        .replace(/[〇一二三四五六七八九十百千万0-9]+/g, m => {
            if (/^[0-9]+$/.test(m)) return m;
            const D = "〇一二三四五六七八九", U = { 十: 10, 百: 100, 千: 1000 };
            if (/^[〇一二三四五六七八九]{2,}$/.test(m)) return [...m].map(c => D.indexOf(c)).join("");
            let tot = 0, sec = 0, n = "", has = false;
            for (const c of m) {
                if (/[0-9]/.test(c)) { n += c; has = true; }
                else if (D.includes(c)) { n = String(D.indexOf(c)); has = true; }
                else if (U[c]) { sec += (has ? +n : 1) * U[c]; n = ""; has = false; }
                else { tot += (sec + (has ? +n : 0) || 1) * 10000; sec = 0; n = ""; has = false; }
            }
            return String(tot + sec + (has ? +n : 0));
        });
}
/**
 * 初稿の点検（2026-12-25）。問題が見つかったときだけ推敲に回し、無料枠の回数を節約する。
 * 見つけられるのは形の問題と、数字のある史実の創作だけ（数字の無い創作は、書く側への指示で抑える）。
 */
function draftIssues(lines, anchors, built) {
    const L = (lines || []).map(String).filter(l => l && !l.startsWith("["));
    const t = L.join("\n"), out = [];
    if (L.length < 28) out.push(`短すぎる（${L.length}行）。具体の細部と「その後」を足す`);
    if (L.length > 62) out.push(`長すぎる（${L.length}行）。繰り返しと説明を削る`);
    if (!/「[^」]{4,}」/.test(L.slice(0, 12).join(""))) out.push("冒頭に情報源の話し言葉が無い。短く引用する");
    const soudesu = (t.match(/そうです[。」]?|とのことです/g) || []).length;
    if (soudesu >= 3) out.push(`「〜そうです」が${soudesu}回ある。言い切りに直す`);
    if (/気温|[0-9０-９一二三四五六七八九十]+(度の|℃)/.test(t)) out.push("気温などの数字が入っている。体感の言葉に直す");
    if (!/矛先/.test((built && built.ending) || "") && /あなた/.test(L.slice(-5).join(""))) out.push("指定に無い読者への呼びかけ（あなた）で終わっている。指定の締めの型に戻す");
    if ((t.match(/(怖い|恐ろし|不気味|ゾッと|恐怖)/g) || []).length >= 3) out.push("感情語が多い。五感の具体に置き換える");
    // 史実の数字の創作: 年号・3桁以上の人数などが、渡した事実のどこにも無い
    const src = kanToNum((anchors || []).map(a => a.text).join("\n"));
    const nums = new Set();
    kanToNum(t).replace(/([0-9]{3,})\s*(年(?!前)|人|名|体|柱|点)/g, (m, n) => { if (!src.includes(n) && !(n.endsWith("0000") && src.includes(n.slice(0, -4) + "0000"))) nums.add(m); return m; });
    // 像のヒントが、土地の史実として書かれている
    const card = (anchors || []).find(a => a.kind === "card");
    if (card) {
        const past = /(かつて|昔|当時|江戸|明治|大正|昭和|戦後|震災|空襲|出土|掘り|調査|記録|見つかっ|出たんだ|出たそう|と一緒に出)/;
        const leak = (card.motifs || []).filter(m => m.length >= 4 && !card.facts.includes(m) && L.some(l => l.includes(m) && past.test(l)));
        if (leak.length) out.push(`「${leak.join("」「")}」は史実ではないのに、土地の過去として書かれている。錨1の「■事実」の言葉に直す`);
    }
    if (nums.size) out.push(`渡した事実に無い数字の史実がある（${[...nums].join("・")}）。消す`);
    return out;
}

function buildRefinePrompt(draftRaw, anchors, ex) {
    const facts = anchors.length
        ? anchors.map((a, i) => `【錨${i + 1}】${a.text.slice(0, a.kind === "card" ? 1500 : 220)}`).join("\n")
        : "(錨なし)";
    return `# あなたは実話怪談の名編集者
新耳袋・平山夢明・川奈まり子の本を手がけてきた。目指すのは、聞き手に恐怖か得体の知れない不安を残し、誰かに話したくなる一話。下の【初稿】を、**同じ話のまま**「もっと怖く、もっと具体的に、もっと余韻が残る」ように書き直す。
新しい話に作り替えない。登場人物・骨格・語り手の枠・使った土地の事実は保つ。
${ex && ex.issues && ex.issues.length ? `
【この初稿で見つかった問題（最優先で直す）】
${ex.issues.map(x => "- " + x).join("\n")}
` : ""}${anchors[0] && anchors[0].kind === "card" ? `
【いわくカードの話の点検】
- 土地の過去について書いた文を一つずつ、下の錨1の「■事実」と照らす。**書かれていない史実は消す**。「■像のヒント」は史実ではないので、過去の事実として書かれていたら、事実の言葉に直す。
- 怪異の像がはっきり現れるのは2回まで。土地の事実と重ねるのは終盤の一点だけ。説明が続いていれば削る。
` : ""}
【書き直しの観点（上から順に効く）】
1. **説明を削る**: 怪異の正体・理由・因果を説明している文、読者に感想を言わせる文、「〜のです」で回収する文を消す。わからないまま残すほうが怖い。
2. **抽象を具体へ**: 「不気味な」「異様な」「何か」「気配」だけの文を、五感の具体（光の色・音の種類・におい・温度・手触り・数）に置き換える。感情語（怖い・ゾッとした等）は使わない。
   - ただし**ミリ・センチ・メートル等の測った数値は一話に一つまで**。数字で測るより、体の感覚（指一本ぶん・息がかかるほど）で書く。
3. **日常の手触りを足す**: 体験者の生活の具体（持ち物・習慣・いつもの道順・部屋の様子）を1〜2点だけ足し、そこに入り込む“わずかなズレ”を際立たせる。
4. **ズレを段階で強める**: 最初の違和感 → 二度目は少し大きく → 三度目で決定的、のように積み上げる。同じ強さの出来事を並べない。
5. **最後の2〜3行を研ぐ**: 余計な締めの文・まとめ・教訓を削る。山場の後に「実は〜だった」「後で知ったのだが〜」と経緯の説明が続いていれば、短くするか消して余韻を残す。最後の一文は短く、初稿の締めの型のまま、言い切らずに断つ。
   - 初稿の締めの型（情報源のひと言／当事者だった／帰り道の小さな出来事／後日談／宙吊り／読者への呼びかけ）は変えない。**初稿に読者への呼びかけが無ければ、足さない**。研ぐのは言葉であって、型ではない。
6. **定番の扱い（鉄則8）**: 赤い服の女・長い黒髪・鏡の人影などの定番は、土地の事実や流れに必然があり怖さを増すなら残す。必然がなく“怪談らしさ”のためだけなら、生活の中の具体的な違和感に置き換える。
7. **テンポ**: 状況は長めの文、怪異の瞬間は短文の畳みかけ。強い展開の前後に空行で間。
8. **実話らしさと「話したくなる一点」（2026-10-10）**:
   - 話の出どころ（店主・運転手・知り合いなど、その場所を知る人）と、聞いた場面が立っているか。情報源の短い話し言葉（「」）が1〜3か所あるか。無ければ足す。
   - 体験が、誰にでも覚えのある身近な生活の場面から始まっているか。抽象的なら具体に。
   - 土地の背景（いわく）と体験が、どこかで重なっているか。重なりは説明せず、聞き手が気づく形に。
   - 一行で言い直せる、忘れられない像・決まりごと・数・言葉が一つあるか。弱ければ研ぐ（増やさない）。
   - 聞き終えて、恐怖か得体の知れない不安が残るか。残らなければ、説明を削り、最後の数行を研ぐ。
   - 気温などの数字、天気の繰り返し、文末の「〜そうです／〜だそうです」が残っていれば直す。
${ex && ex.weather ? `8. いまの空模様は「${ex.weather}」。初稿で天気が読者の“いま”と矛盾していれば直す。重ねるのは一度だけ。{{TIME}}（時間帯）と同じ文で「昼下がり」「夜」など時間帯の言葉を重ねない。` : ""}

【絶対に守ること（初稿の規則をそのまま引き継ぐ）】
- 冒頭の「誰から聞いた話か」（情報源と聞いた場面）と、末尾の手渡しを必ず残す。情報源の店名・実名は出さない。
- 土地の事実は下の錨にあるものだけ。**錨に無い事実風の嘘を足さない**。地名・事件・年代を新しく作らない。${IWAKU_UNBLURRED ? "錨にあるいわく（事件・事故・死・祟り）は具体のまま残してよい。錨に無い被害者の名前や細部は足さない。話の中の誰かが口にする根拠のない噂は残してよい" : "事件・死はぼかしたまま"}。
- 1文1行、全体35〜50行。文末の「〜そうです／〜だそうです／〜とのことです」は禁止。{{TIME}} は冒頭で1回だけ（初稿にあれば残す）。
- 演出タグ（[SOUND:..]/[VISUAL:..]）は初稿のものを、対応する出来事の行の直後に残す。新しく増やさない（無音以外で合計3個まで）。
- **音のタグは、直前の行にその音が書かれているときだけ残す**。書き直しで音の描写が消えたらタグも消す。音の場面は擬音（「コン、コン。」「カツッ……カツッ……」）で書くと効く。「しん、と静まり返る」場面には [SOUND:SILENCE] を置いてよい。
- 実在の個人・住宅・営業中の店舗に怪異を紐づけない。読者を移動させない。
- 出力は初稿と**同じ形式**（[STORY]〜[/STORY] と [META]〜[/META]）。METAのJSONは初稿の値を基本に、題が弱ければ直してよい。前置き・解説は一切書かない。

【この土地の事実の錨】
${facts}

【初稿】
${draftRaw}`;
}

// ---------- 2026-10: 設定の料金表（選んだ生成モデルに合わせて書き換える） ----------
// 1話あたりの実測ベースの概算（2026-10測定・150円/ドル）。声は別モデル(TTS)なので生成モデルに関係なく同じ。
const MODEL_COST = {
    "gemini-3.8-flash":       { name: "おすすめ",   make: PRICE_UP ? "約3.4円" : "約1.7円", wait: "約20秒", free: true },   // 2026-10-11実測。2027-01-01に2倍
    "gemini-3.5-flash-lite":  { name: "安い・速い", make: "約0.4円", wait: "約5秒",  free: true },
    "gemini-3.1-pro-preview": { name: "最高品質",   make: "約6円",   wait: "約40秒〜", free: false }   // VERIFY: 待ち時間は実測少なめ
};
function renderCostTable() {
    const sel = document.getElementById("model-select");
    const box = document.getElementById("cost-box");
    if (!sel || !box) return;
    const c = MODEL_COST[sel.value] || MODEL_COST["gemini-3.8-flash"];
    const free = (v) => c.free ? v : "使えません";
    box.innerHTML = `
        <table class="cost-table">
            <caption>1話あたりの料金と待ち時間の目安（${c.name}のモデル）</caption>
            <thead><tr><th></th><th>無料枠のキー</th><th>支払い登録したキー</th><th>待ち時間</th></tr></thead>
            <tbody>
                <tr><th>怪談をつくる</th><td>${free("0円")}</td><td>${c.make}</td><td>${c.wait}</td></tr>
                <tr><th>＋推敲（必要なときだけ）</th><td>${free("0円")}</td><td>＋${c.make}</td><td>＋${c.wait}</td></tr>
                <tr><th>＋語り手の声</th><td>0円<sup>※</sup></td><td>＋${PRICE_UP ? "約14円" : "約7円"}</td><td>読みながら</td></tr>
            </tbody>
        </table>
        ${c.free ? "" : '<p class="note">このモデルは支払い登録したキーでのみ使えます。無料枠のキーでは、自動で「おすすめ」のモデルに切り替えて作ります（0円）。</p>'}`;
}

/** 待ち時間に見せる「〇〇市〇〇」（市区町村＋町名。重なりは省く。取れなければ都道府県） */
function placeLabelOf(geo) {
    const parts = [];
    for (const p of [geo.city, geo.ward, geo.town]) {
        const v = String(p || "").trim();
        if (v && !parts.some(x => x.includes(v) || v.includes(x))) parts.push(v);
    }
    return parts.join("") || geo.prefecture || "";
}

// ---------- 2026-10-10: 語り手の声の読み間違い対策 ----------
// 声(TTS)には、読み間違えやすい語をひらがなに置き換えた文を渡す（画面の文字はそのまま）。
// 読みの出どころ: ①土地の事実(Wikipedia)の「語（よみ）」 ②AIが本文に添えた読み。①を優先。
function cleanReadings(list) {
    const out = [];
    (Array.isArray(list) ? list : []).forEach(o => {
        if (!o || typeof o !== "object") return;
        const w = String(o.w || "").trim(), r = String(o.r || "").trim().replace(/\s+/g, "");
        if (w.length < 2 || w.length > 20 || !/[一-龥々〆ヶヵ]/.test(w)) return;     // 漢字を含む2字以上だけ
        if (!r || r.length > 40 || !/^[ぁ-ゖァ-ヺー・]+$/.test(r)) return;          // 読みはかなだけ
        if (r.length < w.length || r.length > w.length * 5) return;                // 読みの長さが不自然なものは捨てる
        if (!out.some(x => x.w === w)) out.push({ w, r });
    });
    return out.slice(0, 40);
}
/** 土地の事実の本文から「漢字語（よみ）」を拾う（Wikipediaの書き方） */
function readingsFromAnchors(anchors) {
    const out = [];
    const re = /([一-龥々〆ヶヵ]{2,12})[（(]([ぁ-ゖー・ ]{2,30})[、,）)]/g;   // かっこ直前の漢字の連なりだけ
    (anchors || []).forEach(a => {
        const t = String(a.head || "") + " " + String(a.text || "") + " " + String(a.title || "");
        let m; while ((m = re.exec(t))) out.push({ w: m[1], r: m[2] });
    });
    return cleanReadings(out);
}

function parseGenerated(text, anchors) {
    const storyMatch = text.match(/\[STORY\]([\s\S]*?)\[\/STORY\]/);
    const metaMatch = text.match(/\[META\]([\s\S]*?)\[\/META\]/);
    const storyText = (storyMatch ? storyMatch[1] : text).trim();
    const lines = storyText.split(/\r?\n/).map(l => l.trim());
    while (lines.length && lines[0] === "") lines.shift();
    while (lines.length && lines[lines.length - 1] === "") lines.pop();

    let meta = {};
    if (metaMatch) {
        try {
            const jsonStr = metaMatch[1].trim().replace(/^```json?/, "").replace(/```$/, "").trim();
            meta = JSON.parse(jsonStr);
        } catch (e) {
            Logger.warn("METAのJSONパース失敗(フォールバックで続行)", String(e.message));
            meta = {};
        }
    }
    const used = Array.isArray(meta.usedAnchors) ? meta.usedAnchors : anchors.map((_, i) => i + 1);
    const credits = anchors
        .filter((a, i) => a.kind === "card" || used.includes(i + 1))     // カードは話の芯なので必ず出典に載せる
        .map(a => ({ fact: (a.credit || a.text).slice(0, 160), source: a.source, url: a.url, distM: a.distM ?? null }));

    return {
        title: typeof meta.title === "string" ? meta.title.slice(0, 20) : "",
        tags: Array.isArray(meta.tags) ? meta.tags.slice(0, 5).map(String) : [],
        shareText: typeof meta.shareText === "string" ? meta.shareText.slice(0, 90) + " #イマココ怪談" : "いまいる場所の怪談を聞いた。 #イマココ怪談",
        lines,
        credits,
        ambience: AMBIENCES.includes(meta.ambience) ? meta.ambience : "",
        fear: ["mild", "standard", "intense"].includes(meta.fear) ? meta.fear : "",   // 演出の強さ(2026-10・AI判定)
        readings: cleanReadings(meta.readings),   // 読み上げ用の読み(2026-10-10)
        creditsNote: credits.length
            ? "この怪談はフィクションです。ただし、上の土地の事実は本物です。"
            : "この怪談はフィクションです。"
    };
}

// ---------- メインフロー ----------

if (typeof document !== "undefined") document.addEventListener("DOMContentLoaded", () => {
    const btn = document.getElementById("generate-btn");
    const statusEl = document.getElementById("status");
    const apiKeyInput = document.getElementById("api-key");

    const savedKey = localStorage.getItem("imakoko_api_key");
    if (savedKey) apiKeyInput.value = savedKey;

    // ---- APIキーの保存と判定(2026-10) ------------------------------------------
    // 判定はモデル一覧を1件取るだけの通信で行う（文章を作らないので料金はかからない）
    const keyStatus = document.getElementById("api-key-status");
    const keySaveBtn = document.getElementById("api-key-save");
    function showKeyStatus(cls, text) {
        if (!keyStatus) return;
        keyStatus.className = "key-status" + (cls ? " " + cls : "");
        keyStatus.textContent = text;
    }
    const looksLikeKey = (k) => /^AIza[0-9A-Za-z_\-]{35}$/.test(k);
    async function verifyKey(key) {
        if (!/^https?:$/.test(location.protocol)) return { state: "warn", text: "この画面では通信できないため確認できません。ブラウザでサイトのURLを開いてください。" };
        try {
            const res = await fetch(`${GEMINI_API_BASE}/models?pageSize=1`, { headers: { "x-goog-api-key": key } });
            if (res.ok) return { state: "ok", text: "✓ 有効なキーです。この端末に保存しました。" };
            const body = await res.text();
            if (/API_KEY_INVALID|API key not valid|API key expired/i.test(body) || res.status === 400) {
                return { state: "ng", text: "✗ このキーは使えません（無効か期限切れ）。Google AI Studio でキーを確かめてください。" };
            }
            if (res.status === 403) return { state: "ng", text: "✗ このキーでは Gemini API が許可されていません（APIが無効、または利用制限）。" };
            if (res.status === 429) return { state: "warn", text: "△ キーは届きましたが、いま利用回数の上限に達しています。少し待ってからお試しください。" };
            return { state: "warn", text: `△ 確認できませんでした（エラー ${res.status}）。時間をおいてもう一度お試しください。` };
        } catch (e) {
            return { state: "warn", text: "△ 通信できず確認できませんでした。電波の良い場所でもう一度お試しください。" };
        }
    }
    async function saveAndVerify() {
        const key = apiKeyInput.value.trim();
        if (!key) {   // 空で押したら、保存済みのキーを消す（プライバシーポリシー6）
            if (localStorage.getItem("imakoko_api_key")) {
                localStorage.removeItem("imakoko_api_key");
                showKeyStatus("", "保存されていたキーを、この端末から消しました。");
            } else showKeyStatus("ng", "APIキーを入力してください。");
            return;
        }
        localStorage.setItem("imakoko_api_key", key);
        if (!looksLikeKey(key)) {
            showKeyStatus("warn", "△ 保存しましたが、キーの形が見慣れません（通常は「AIza」で始まる39文字）。確認しています…");
        } else {
            showKeyStatus("", "確認しています…");
        }
        if (keySaveBtn) keySaveBtn.disabled = true;
        const r = await verifyKey(key);
        if (keySaveBtn) keySaveBtn.disabled = false;
        showKeyStatus(r.state, r.text);
        Logger.info("APIキーの確認", `${r.state}（末尾 ${key.slice(-4)}）`);
    }
    if (keySaveBtn) keySaveBtn.addEventListener("click", saveAndVerify);
    apiKeyInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveAndVerify(); } });
    // 入力中は形だけ見る（通信しない）
    apiKeyInput.addEventListener("input", () => {
        const k = apiKeyInput.value.trim();
        if (!k) showKeyStatus("", "");
        else if (looksLikeKey(k)) showKeyStatus("", "形はOKです。「保存して確認」を押すと、使えるキーか確かめます。");
        else showKeyStatus("warn", "キーの形が違うようです（通常は「AIza」で始まる39文字）。");
    });
    // 開いたとき、保存済みのキーがあれば静かに確認して結果を表示
    if (savedKey) {
        showKeyStatus("", `保存済みのキー（末尾 ${savedKey.slice(-4)}）を確認しています…`);
        verifyKey(savedKey).then(r => showKeyStatus(r.state, r.state === "ok"
            ? `✓ 保存済みのキー（末尾 ${savedKey.slice(-4)}）は有効です。` : r.text));
    }

    // モデル選択の復元・保存
    const modelSelect = document.getElementById("model-select");
    const savedModel = localStorage.getItem("imakoko_model");
    if (savedModel && modelSelect && [...modelSelect.options].some(o => o.value === savedModel)) {
        modelSelect.value = savedModel;
    }
    if (modelSelect) {
        modelSelect.addEventListener("change", () => { localStorage.setItem("imakoko_model", modelSelect.value); renderCostTable(); });
    }
    renderCostTable();

    // 語り手の声(読み上げ)のON/OFF。初期OFF。OFFの間は音声生成を一切行わない(settings.js)
    const voiceToggle = document.getElementById("voice-enabled");
    if (voiceToggle && window.ImakokoSettings) {
        voiceToggle.checked = ImakokoSettings.voiceEnabled();
        voiceToggle.addEventListener("change", () => {
            ImakokoSettings.setVoiceEnabled(voiceToggle.checked);
            Logger.info("語り手の声", voiceToggle.checked ? "ON" : "OFF");
        });
    }

    // 推敲のON/OFF(初期ON)
    const refineToggle = document.getElementById("refine-enabled");
    if (refineToggle && window.ImakokoSettings) {
        refineToggle.checked = ImakokoSettings.refineEnabled();
        refineToggle.addEventListener("change", () => {
            ImakokoSettings.setRefineEnabled(refineToggle.checked);
            Logger.info("推敲", refineToggle.checked ? "ON" : "OFF");
        });
    }

    Logger.info("イマココ怪談 起動", {
        ua: navigator.userAgent.slice(0, 80),
        secure: window.isSecureContext,
        online: navigator.onLine
    });

    // ログパネルの操作
    document.getElementById("log-copy").addEventListener("click", async () => {
        const text = Logger.text() || "(ログは空です)";
        const btnEl = document.getElementById("log-copy");
        try {
            await navigator.clipboard.writeText(text);
            btnEl.textContent = "コピーしました";
        } catch (e) {
            // clipboard API が使えない場合のフォールバック
            const ta = document.createElement("textarea");
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand("copy");
            ta.remove();
            btnEl.textContent = "コピーしました";
        }
        setTimeout(() => btnEl.textContent = "ログをコピー", 2000);
    });
    document.getElementById("log-clear").addEventListener("click", () => Logger.clear());

    function setStatus(text, cls = "") {
        statusEl.textContent = text;
        statusEl.className = "status " + cls;
    }

    // 通信できない開き方(アプリ内プレビュー・file://等)を起動時に検知して案内する
    const OPEN_IN_BROWSER = "ブラウザのアドレスバーに http://localhost:8000/index.html を入れて開いてください（公開後はサイトのURL）。";
    const isWebOrigin = /^https?:$/.test(location.protocol);
    if (!isWebOrigin) {
        setStatus("この画面では通信できないため、怪談を生成できません。" + OPEN_IN_BROWSER, "error");
        Logger.warn("通信できない開き方を検知", location.protocol);
    }

    btn.addEventListener("click", async () => {
        if (!isWebOrigin) {
            setStatus("この画面では通信できないため、怪談を生成できません。" + OPEN_IN_BROWSER, "error");
            return;
        }
        const apiKey = apiKeyInput.value.trim();
        if (!apiKey) {
            document.getElementById("settings").open = true;
            setStatus("Gemini APIキーを設定してください。", "error");
            Logger.warn("APIキー未設定のため中断");
            return;
        }
        localStorage.setItem("imakoko_api_key", apiKey);
        btn.disabled = true;

        try {
            // 1. 位置情報
            setStatus("……あなたの座標を、探しています……", "tuning");
            const pos = await getPosition();
            const lat = pos.coords.latitude, lon = pos.coords.longitude;
            Logger.info("測位成功", { lat: lat.toFixed(5), lon: lon.toFixed(5), accuracy: Math.round(pos.coords.accuracy) + "m" });

            // 2. 錨収集(並列)
            setStatus("……この土地の記憶を、掘り起こしています……", "tuning");
            const [geo, localSpots, wiki, iwaku, weather, pinsForWeights] = await Promise.all([
                reverseGeocode(lat, lon),
                fetchLocalSpotAnchors(lat, lon),
                fetchWikipediaAnchors(lat, lon),
                fetchIwakuAnchors(lat, lon),                                       // いわく(2026-10-10)
                fetchWeather(lat, lon),                                            // いまの空模様(2026-10)
                ImakokoDB.getAllPins().catch(() => [])                             // 星評価→骨格の重み(2026-10)
            ]);
            const weights = skeletonWeights(pinsForWeights);
            // 2026-10-12: 直近の話（新しい順に6話）で使ったもの。いわく・相手・場面・骨格・締め・怖さの種類・技を避ける
            const recentPins = (pinsForWeights || []).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 6);
            const recent = {
                anchors: new Set(recentPins.flatMap(p => (p.credits || []).map(c => String(c.source || "").replace(/^Wikipedia: /, "")))),
                tellers: recentPins.slice(0, 4).map(p => p.teller).filter(Boolean),
                lifes: recentPins.slice(0, 4).map(p => p.life).filter(Boolean),
                skeletons: recentPins.map(p => p.skeleton).filter(Boolean),
                endings: recentPins.slice(0, 2).map(p => p.ending).filter(Boolean),
                fearTypes: recentPins.slice(0, 2).map(p => p.fearType).filter(Boolean),
                crafts: recentPins.slice(0, 2).flatMap(p => p.crafts || [])
            };
            Logger.info("いまの空模様", weather || "(取得できず→天気なしで生成)");
            Logger.info("骨格の重み", Object.keys(weights).length ? `${Object.keys(weights).length}種に評価反映` : "(評価なし→均等)");
            // 自然災害伝承碑は現状タイルが取得不能(z12が全座標404)。毎回の無駄打ちとデッド錨を避けるため停止。
            // 正しい配信ズーム/形式を確定してから fetchDisasterLore を再投入する(BUGLOG #11)。
            const lore = [];
            // 自前スポット(最も統制された“その場所固有の事実”)を先頭に、続けて伝承碑・Wikipediaを近い順に。
            const localFirst = localSpots
                .slice()
                .sort((a, b) => (a.priority - b.priority) || ((a.distM ?? 9e9) - (b.distM ?? 9e9)));
            const rest = [...lore, ...wiki]
                .sort((a, b) => (a.distM ?? 9e9) - (b.distM ?? 9e9));
            // 2026-10-10: いわく（濃い順・最大3）を先頭に。近いだけの無難な記事は後ろへ（背景用）
            const seen = new Set();
            // いわく: 最近使ったものは濃さを3割に下げ、上位から濃さに応じたくじで最大3件（毎回同じ刑場にならないように）
            const iwakuPool = iwaku.map(a => ({ a, w: a.iwaku * (recent.anchors.has(a.title) ? 0.3 : 1) }));
            const iwakuPick = [];
            while (iwakuPick.length < 3 && iwakuPool.length) {
                let r = Math.random() * iwakuPool.reduce((t, o) => t + o.w, 0), k = 0;
                for (; k < iwakuPool.length - 1; k++) { if ((r -= iwakuPool[k].w) < 0) break; }
                iwakuPick.push(iwakuPool.splice(k, 1)[0].a);
            }
            if (iwakuPick.length) Logger.info("いわくのくじ", iwakuPick.map(a => `${a.title}${recent.anchors.has(a.title) ? "(最近使用)" : ""}`).join(" / "));
            // 2026-12-25: いわくカードがあれば、それを芯にする（他は町の風景として2つまで）。最近10話で使ったカードは使わない
            const usedCards = (pinsForWeights || []).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 10).map(p => p.cardId).filter(Boolean);
            const card = await pickIwakuCard(lat, lon, usedCards);
            if (card) Logger.info("いわくカードを採用", `${card.title}(${card.distM}m・${card.level})`);
            const anchors = card ? [card, ...[...localFirst, ...rest].slice(0, 2)] : [...iwakuPick, ...localFirst, ...rest]
                .filter(a => { const k = a.title; if (seen.has(k)) return false; seen.add(k); return true; })
                .slice(0, 5);
            Logger.info(`錨収集完了: ${anchors.length}本(近い順)`,
                anchors.map(a => `${a.title}(${a.distM != null ? a.distM + "m" : "?"})`).join(" / ") || "(なし→場所タイプで生成)");

            // 待ち時間: 集めた「この土地の記録」を取材メモのように見せる（無ければ怪談の小話）
            if (window.ImakokoWaitFeed) ImakokoWaitFeed.start(placeLabelOf(geo), anchors);

            // 3. 生成
            const chosenModel = modelSelect ? modelSelect.value : null;
            Logger.info("選択モデル", chosenModel || "(既定チェーン)");
            setStatus("……この座標の周波数に、合わせています……", "tuning");
            const built = buildPrompt(geo, anchors, new Date(), { weather, weights, recent });
            Logger.info("今回の指定", `相手: ${built.teller} / 場面: ${built.life} / 怖さ: ${String(built.fearType).split(":")[0]} / 締め: ${String(built.ending).slice(0, 14)} / 強い演出: ${built.strongFx ? "可" : "なし"} / 隠し味: ${built.crafts.length ? built.crafts.join(", ") : "なし"}`);
            const onSwitch = () => setStatus("……混線しています。別の周波数を、探しています……", "tuning");
            const raw = await callGemini(apiKey, built.prompt, chosenModel, { onSwitch });
            const writerModel = callGemini.lastModel;
            let story = parseGenerated(raw, anchors);
            // 推敲(2026-10): 編集者AIが怖さの観点で添削して書き直す。失敗・異常時は初稿を使う
            let draftLines = null, refined = false;
            const textCount = (ls) => ls.filter(l => l && !String(l).startsWith("[")).length;
            const issues = draftIssues(story.lines, anchors, built);
            Logger.info("初稿の点検", issues.length ? issues.join(" / ") : "問題なし→推敲を省略");
            if (window.ImakokoSettings && ImakokoSettings.refineEnabled() && issues.length && textCount(story.lines) >= 8) {
                try {
                    setStatus("……語りを、研ぎ澄ましています……", "tuning");
                    const raw2 = await callGemini(apiKey, buildRefinePrompt(raw, anchors, { weather, issues }), writerModel, { onSwitch });
                    const story2 = parseGenerated(raw2, anchors);
                    if (/\[STORY\]/.test(raw2) && textCount(story2.lines) >= 20) {
                        draftLines = sanitizeStoryLines(story.lines).lines;   // 比較用に初稿も残す
                        if (!story2.ambience) story2.ambience = story.ambience;
                        if (!story2.title) story2.title = story.title;
                        if (!story2.fear) story2.fear = story.fear;
                        story2.readings = cleanReadings([...(story2.readings || []), ...(story.readings || [])]);
                        story = story2;
                        refined = true;
                        Logger.info("推敲", `採用(初稿${textCount(draftLines)}行→改稿${textCount(story2.lines)}行)`);
                    } else {
                        Logger.warn("推敲", "改稿が形式外/短すぎ→初稿を採用");
                    }
                } catch (e) {
                    Logger.warn("推敲に失敗→初稿を採用", String(e.message).slice(0, 160));
                }
            }
            // 2026-10-12: 禁止の文末「〜のだそうです／〜だそうです／〜とのことです」を言い切りに寄せる（最後の砦）
            story.lines = story.lines.map(l => typeof l === "string" && !l.startsWith("[")
                ? l.replace(/のだそうです。/g, "のだという。").replace(/だそうです。/g, "だという。").replace(/とのことです。/g, "という。") : l);
            // 生成後の安全検品: 特定情報(番地・連絡先)や他言語混入を伏せる(最後の砦)
            const safe = sanitizeStoryLines(story.lines);
            story.lines = safe.lines;
            if (safe.flags.length) {
                Logger.warn(`安全検品: ${safe.flags.length}件を伏せ/除去`,
                    safe.flags.map(f => `${f.type}「${f.original}」`).join(" / "));
            }
            // 音タグの検品: 本文に書かれていない音は外し、無音の場面には無音を足す(2026-10)
            const vs = validateSoundTags(story.lines);
            story.lines = vs.lines;
            if (vs.flags.length) {
                Logger.info(`音タグの検品: ${vs.flags.length}件`, vs.flags.map(f => `${f.type}:${f.tag || ""}「${f.line}」`).join(" / "));
            }
            // 演出タグを雰囲気優先で間引く(合計2〜3個・冒頭末尾なし・強い演出は1回)
            const capped = capGimmicks(story.lines, { maxTotal: 3 });
            story.lines = capped.lines;
            if (!built.strongFx) story.lines = story.lines.filter(l => !/^\[VISUAL:(BLACKOUT|BLINK|FLASH|SHAKE)\]$/.test(String(l).trim()));
            if (capped.flags.length) {
                Logger.warn(`演出を間引き: ${capped.flags.length}件`,
                    capped.flags.map(f => `${f.type}:${f.tag}`).join(" / "));
            }
            const textLineCount = story.lines.filter(l => l && !l.startsWith("[")).length;
            Logger.info("パース完了", { textLines: textLineCount, credits: story.credits.length, title: story.title });
            if (textLineCount < 8) {
                throw new Error(`生成結果が短すぎました(本文${textLineCount}行)。もう一度お試しください。`);
            }

            // 4. 保存(地図のピンになる)
            const pin = {
                id: "pin_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
                createdAt: new Date().toISOString(),
                model: writerModel || chosenModel || "auto",   // 実際に書いたモデル
                cardId: card ? card.cardId : "",               // 使ったいわくカード(2026-12-25)
                issues,                                        // 初稿の点検結果
                skeleton: built.skeleton,   // 使った話の骨格(評価集計で弱い骨格を炙り出す)
                crafts: built.crafts,       // 渡した怪談師の技(2026-10。★評価と突き合わせて効き目を見る)
                teller: built.teller, life: built.life,   // 話を聞いた相手・身近な場面(2026-10-10。★評価と突き合わせる)
                ending: built.ending, fearType: built.fearType, strongFx: built.strongFx,   // 締め・怖さの種類・強い演出(2026-10-12)
                readings: cleanReadings([...readingsFromAnchors(anchors), ...(story.readings || [])]),   // 声の読み(2026-10-10)
                rating: 0,                  // 読者の星評価(0=未評価, 1〜5)
                // 評価集計用(改善のため): 主な錨=スポット名/出典 と エリア名。生GPSは集計に送らない(プライバシー)。
                spotName: (anchors[0] && (anchors[0].title || anchors[0].source)) || "",
                area: (anchors[0] && anchors[0].areaLabel) || geo.town || "",
                lat, lon,
                placeName: geo.town || geo.address || "名前のない場所",
                prefecture: geo.prefecture || "",   // 都道府県(2026-10。地図の一覧の絞り込み・並び替え用)
                title: story.title || (geo.town || "この場所") + "の話",
                tags: story.tags,
                duration: "約3分",
                lines: story.lines,
                ambience: story.ambience,   // 舞台の環境音(2026-10)。空なら読む画面で本文から推定
                // 演出の強さ(2026-10)。AIの判定→無ければ本文から推定。読む画面の灯り・恐怖演出の量になる
                fear: story.fear || (window.ImakokoSettings ? ImakokoSettings.estimateFear(story.lines) : "standard"),
                fearBy: story.fear ? "ai" : "estimate",
                weather: weather || "",     // 生成時の空模様(2026-10)
                refined,                    // 推敲を通したか(2026-10)
                draftLines,                 // 推敲前の初稿(比較用。推敲しなかった場合は null)
                credits: story.credits,
                creditsNote: story.creditsNote,
                shareText: story.shareText
            };
            await ImakokoDB.savePin(pin);
            Logger.info("保存完了", { id: pin.id, place: pin.placeName });

            // 5. ビューアへ
            setStatus("……つながりました。", "done");
            setTimeout(() => { location.href = `./viewer.html?pin=${encodeURIComponent(pin.id)}`; }, 800);
        } catch (e) {
            console.error(e);
            Logger.error("パイプライン失敗", {
                name: e.name, code: e.code, status: e.status,
                message: String(e.message || e).slice(0, 300)
            });
            if (e.stack) Logger.error("stack", String(e.stack).split("\n").slice(0, 4).join(" ← "));
            let msg = geoErrorMessage(e) || ("失敗しました: " + (e.message || e));
            // 全部の通信が失敗した(=ネット接続なし/通信禁止の画面)なら、原因と対処を分かりやすく
            if (/Failed to fetch|NetworkError|Load failed/i.test(String(e.message || e))) {
                msg = isWebOrigin
                    ? "通信できませんでした。インターネット接続を確認して、もう一度お試しください。"
                    : "この画面では通信できないため、怪談を生成できません。" + OPEN_IN_BROWSER;
            }
            if (e.code === 3 || e.code === 2) {
                msg += " 端末の位置情報が使えない場合は、設定欄で座標を手動入力できます。";
                document.getElementById("settings").open = true;
            }
            if (window.ImakokoWaitFeed) ImakokoWaitFeed.stop();
            setStatus(msg, "error");
            document.getElementById("log-panel").open = true; // 失敗時はログを自動展開
            btn.disabled = false;
        }
    });

    // 集めた怪談の数を表示
    ImakokoDB.getAllPins().then(pins => {
        if (pins.length) {
            document.getElementById("pin-count").textContent = `あなたによって産まれた怪談 ── ${pins.length}話`;
        }
    }).catch(() => { /* noop */ });
});

// Node(サンプル生成ハーネス)から関数を再利用するためのexport。ブラウザでは無害。
if (typeof module !== "undefined" && module.exports) {
    module.exports = { cardToAnchor, draftIssues, kanToNum, validateSoundTags, buildPrompt, pickVariety, skeletonWeights, seasonOf, buildRefinePrompt, timeBand, distanceLabel, callGemini, parseGenerated, sanitizeStoryLines, capGimmicks };
}
