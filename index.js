import puppeteer from "puppeteer";
import { google } from "googleapis";
import crypto from "crypto";
import cron from "node-cron";

// -----------------------------
// Utils
// -----------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function nowISO() {
  return new Date().toISOString(); // เก็บเป็น UTC เสถียรสุด
}

function toMobileGroupUrl(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!u.hostname.includes("facebook.com")) return url;
    u.hostname = "m.facebook.com";
    // ตัด query ที่ทำให้เพี้ยนในบางเคส
    u.searchParams.delete("__cft__");
    u.searchParams.delete("__tn__");
    return u.toString();
  } catch {
    return url;
  }
}

function parseGroupUrls(raw) {
  if (!raw) return [];
  const s = String(raw).trim();
  if (!s) return [];

  // JSON array support
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr.map(String).map((x) => x.trim()).filter(Boolean);
    } catch {}
  }

  // newline/comma separated
  return s
    .split(/\r?\n|,/g)
    .map((x) => x.trim())
    .filter(Boolean);
}

function safeInt(x) {
  const n = Number(String(x).replace(/[^0-9]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function makeId(parts) {
  return crypto.createHash("sha1").update(parts.join("|"), "utf8").digest("hex");
}

function normalizeText(t) {
  return String(t || "")
    .replace(/\s+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// -----------------------------
// Google Sheets
// -----------------------------
async function getSheetsClient() {
  const credsRaw = process.env.GOOGLE_CREDENTIALS;
  if (!credsRaw) throw new Error("GOOGLE_CREDENTIALS not set");

  let creds;
  try {
    creds = JSON.parse(credsRaw);
  } catch {
    throw new Error("GOOGLE_CREDENTIALS must be valid JSON (service account)");
  }

  const scopes = ["https://www.googleapis.com/auth/spreadsheets"];
  const auth = new google.auth.JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes,
  });

  await auth.authorize();
  return google.sheets({ version: "v4", auth });
}

async function ensureHeaderRow(sheets, spreadsheetId, sheetName, header) {
  const range = `${sheetName}!A1:Z1`;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range });
  const row = res.data.values?.[0] || [];
  const same = header.every((h, i) => (row[i] || "") === h);
  if (!same) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: "RAW",
      requestBody: { values: [header] },
    });
  }
}

async function appendRows(sheets, spreadsheetId, sheetName, rows) {
  if (!rows.length) return;
  const range = `${sheetName}!A:Z`;
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: rows },
  });
}

// -----------------------------
// Facebook scraping (Hybrid Layout)
// -----------------------------
async function launchBrowser() {
  return puppeteer.launch({
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-zygote",
      "--single-process",
    ],
  });
}

async function preparePage(page) {
  // UA มือถือ = DOM ง่ายกว่า มักเสถียรกว่า
  await page.setUserAgent(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
  );
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });

  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  page.setDefaultNavigationTimeout(90_000);
  page.setDefaultTimeout(30_000);
}

function getCookiesFromEnv() {
  const raw = process.env.COOKIES_JSON;
  if (!raw) throw new Error("COOKIES_JSON not set");
  let cookies;
  try {
    cookies = JSON.parse(raw);
  } catch {
    throw new Error("COOKIES_JSON must be a JSON array of cookies");
  }
  if (!Array.isArray(cookies)) throw new Error("COOKIES_JSON must be an array");
  return cookies;
}

async function applyCookies(page) {
  const cookies = getCookiesFromEnv();
  const patched = cookies.map((c) => {
    const out = { ...c };
    if (!out.domain) out.domain = ".facebook.com";
    if (!out.path) out.path = "/";
    return out;
  });
  await page.setCookie(...patched);
  console.log(`🍪 Cookies applied (${patched.length})`);
}

async function humanNudge(page) {
  try {
    await page.mouse.move(50, 50);
    await sleep(250);
    await page.mouse.move(120, 140);
  } catch {}

  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => window.scrollBy(0, 240));
    await sleep(450 + Math.floor(Math.random() * 350));
  }
}

async function clickIfExists(page, predicates) {
  for (const p of predicates) {
    try {
      const clicked = await page.evaluate((pp) => {
        const nodes = Array.from(document.querySelectorAll(pp.selector));
        const el = nodes.find((n) =>
          (n.innerText || "").trim().toLowerCase().includes(pp.textIncludes)
        );
        if (el) {
          el.click();
          return true;
        }
        return false;
      }, { selector: p.selector, textIncludes: p.textIncludes.toLowerCase() });
      if (clicked) return true;
    } catch {}
  }
  return false;
}

async function ensureFeedHybrid(page) {
  const actions = [
    async () => {
      console.log("⚠️ Feed not ready: nudge scroll");
      await humanNudge(page);
    },
    async () => {
      console.log("⚠️ Feed still not ready: reload + nudge scroll");
      await page.reload({ waitUntil: "domcontentloaded" });
      await sleep(900);
      await humanNudge(page);
    },
    async () => {
      console.log("⚠️ Feed still not ready: try click Discussion/Posts tab");
      await clickIfExists(page, [
        { selector: "a,div[role='link'],span", textIncludes: "discussion" },
        { selector: "a,div[role='link'],span", textIncludes: "โพสต์" },
        { selector: "a,div[role='link'],span", textIncludes: "การสนทนา" },
      ]);
      await sleep(900);
      await humanNudge(page);
    },
    async () => {
      console.log("⚠️ Feed still not ready: click New posts / Sort dropdown");
      await clickIfExists(page, [
        { selector: "a,div[role='link'],span", textIncludes: "new posts" },
        { selector: "a,div[role='link'],span", textIncludes: "โพสต์ใหม่" },
        { selector: "a,div[role='link'],span", textIncludes: "sort" },
        { selector: "a,div[role='link'],span", textIncludes: "จัดเรียง" },
      ]);
      await sleep(900);
      await humanNudge(page);
    },
  ];

  const check = async () => {
    return page.evaluate(() => {
      const a = document.querySelectorAll("div[role='article']").length;
      const b = document.querySelectorAll("div[data-ft]").length;
      return { a, b, ok: a > 0 || b > 15 };
    });
  };

  let state = await check();
  if (state.ok) return { ok: true, ...state };

  for (let i = 0; i < actions.length; i++) {
    await actions[i]();
    state = await check();
    if (state.ok) return { ok: true, ...state };
  }

  return { ok: false, ...state };
}

async function extractPostsHybrid(page, groupUrl, maxPosts = 10) {
  const data = await page.evaluate((limit) => {
    function pickText(el, sel) {
      const n = el.querySelector(sel);
      return n ? (n.innerText || "").trim() : "";
    }

    function pickPostUrl(el) {
      const links = Array.from(el.querySelectorAll("a"));
      const cand = links.find((a) => {
        const href = a.getAttribute("href") || "";
        return href.includes("/groups/") && (href.includes("/posts/") || href.includes("permalink"));
      });
      return cand ? (cand.href || "") : "";
    }

    function parseCounts(text) {
      const clean = (text || "").replace(/,/g, "");
      const m = clean.match(/(\d+[\d\s]*)/);
      return m ? m[1].trim() : "";
    }

    const results = [];

    // Layout A: role=article
    const articles = Array.from(document.querySelectorAll("div[role='article']")).slice(0, limit);
    for (const art of articles) {
      const author = pickText(art, "h3, strong");

      let content = "";
      const contentNode =
        art.querySelector("div[data-ad-preview='message']") ||
        art.querySelector("div[dir='auto']");
      if (contentNode) content = (contentNode.innerText || "").trim();

      let timeText = "";
      const timeLink = Array.from(art.querySelectorAll("a")).find((a) => {
        const t = (a.innerText || "").trim();
        return t && (
          t.includes("ชม") || t.includes("นาที") ||
          t.includes("h") || t.includes("m") || t.includes("d") ||
          t.includes("เมื่อ") || t.includes("Yesterday") || t.includes("Just now")
        );
      });
      if (timeLink) timeText = (timeLink.innerText || "").trim();

      const footer = art.innerText || "";
      const likes = parseCounts(footer.match(/(\d+[\d,\s]*)\s*(ถูกใจ|likes)/i)?.[1] || "");
      const comments = parseCounts(footer.match(/(\d+[\d,\s]*)\s*(ความคิดเห็น|comments)/i)?.[1] || "");

      const postUrl = pickPostUrl(art);
      results.push({ author, content, timeText, likes, comments, postUrl, _layout: "A" });
    }

    // Layout B: data-ft (fallback)
    if (results.length === 0) {
      const blocks = Array.from(document.querySelectorAll("div[data-ft]"))
        .map((el) => ({ el, t: (el.innerText || "").trim() }))
        .filter((x) => x.t && x.t.length > 40);

      for (const b of blocks.slice(0, limit)) {
        const text = b.t;
        const lines = text.split("\n").map((s) => s.trim()).filter(Boolean);
        const author = lines[0] || "";
        const content = text;
        const postUrl = pickPostUrl(b.el);
        const timeText =
          lines.find((l) => /\b(\d+\s*(m|h|d))\b/i.test(l) || /(นาที|ชม\.?|ชั่วโมง|เมื่อวาน|เมื่อ)/.test(l)) || "";

        results.push({ author, content, timeText, likes: "", comments: "", postUrl, _layout: "B" });
      }
    }

    return results;
  }, maxPosts);

  const cleaned = data
    .map((p) => {
      const author = normalizeText(p.author);
      const content = normalizeText(p.content);
      const timeText = normalizeText(p.timeText);
      const likes = safeInt(p.likes);
      const comments = safeInt(p.comments);
      const postUrl = (p.postUrl || "").trim();
      return { groupUrl, author, content, timeText, likes, comments, postUrl, layout: p._layout || "?" };
    })
    .filter((p) => p.content && p.content.length > 30)
    .filter((p, idx, arr) => {
      const key = p.postUrl || makeId([p.groupUrl, p.author, p.content.slice(0, 120)]);
      return arr.findIndex((x) => (x.postUrl || makeId([x.groupUrl, x.author, x.content.slice(0, 120)])) === key) === idx;
    });

  return cleaned;
}

async function getGroupTitle(page) {
  try {
    return await page.evaluate(() => {
      const h1 = document.querySelector("h1");
      if (h1 && (h1.innerText || "").trim()) return (h1.innerText || "").trim();
      const s = document.querySelector("strong") || document.querySelector("h3");
      return s ? (s.innerText || "").trim() : "";
    });
  } catch {
    return "";
  }
}

async function scrapeOneGroup(page, rawUrl, opts) {
  const groupUrlMobile = toMobileGroupUrl(rawUrl);
  const groupUrlWeb = rawUrl;

  console.log(`🔎 Scraping: ${groupUrlMobile}`);

  await page.goto(groupUrlMobile, { waitUntil: "domcontentloaded" });
  await sleep(900);

  const ensured = await ensureFeedHybrid(page);
  const title = await getGroupTitle(page);

  if (!ensured.ok) {
    console.log("❌ Feed never appeared for this run.");
    const debug = await page.evaluate(() => {
      const body = document.body?.innerText || "";
      return {
        url: location.href,
        title: (document.querySelector("h1")?.innerText || "").trim(),
        hasFeed: document.querySelectorAll("div[role='article']").length > 0,
        articles: document.querySelectorAll("div[role='article']").length,
        blocks: document.querySelectorAll("div[data-ft]").length,
        bodyHead: body.slice(0, 800),
      };
    });
    console.log("✅ DEBUG:", JSON.stringify(debug, null, 2));

    // fallback: ไปเว็บเวอร์ชันปกติ เผื่อ DOM มาตามอีกแบบ
    console.log(`↪ fallback goto(web): ${groupUrlWeb}`);
    await page.goto(groupUrlWeb, { waitUntil: "domcontentloaded" });
    await sleep(900);
    await humanNudge(page);
  }

  const posts = await extractPostsHybrid(page, groupUrlWeb, opts.maxPosts);
  return { groupUrl: groupUrlWeb, groupName: title || "", posts, ensured };
}

// -----------------------------
// Main job
// -----------------------------
async function runOnce() {
  const groupUrls = parseGroupUrls(process.env.GROUP_URLS);
  if (!groupUrls.length) throw new Error("GROUP_URLS empty");

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) throw new Error("GOOGLE_SHEET_ID not set");

  const sheetName = process.env.GOOGLE_SHEET_TAB || "ชีต1";
  const maxPosts = Number(process.env.MAX_POSTS || 10);

  // header ให้ “ครบ” ตามชีตล่าสุดของคุณ
  const header = [
    "groupUrl",
    "group name",
    "postUrl",
    "auther",
    "Content",
    "timeText",
    "likes",
    "comments",
    "scraped_at",
    "updated_at",
  ];

  const sheets = await getSheetsClient();
  await ensureHeaderRow(sheets, spreadsheetId, sheetName, header);

  const browser = await launchBrowser();
  const page = await browser.newPage();
  await preparePage(page);

  // set cookies ต้องเข้า base domain ก่อน
  await page.goto("https://m.facebook.com/", { waitUntil: "domcontentloaded" });
  await applyCookies(page);

  const scrapedAt = nowISO();
  let totalRows = 0;

  for (const rawUrl of groupUrls) {
    const { groupUrl, groupName, posts, ensured } = await scrapeOneGroup(page, rawUrl, { maxPosts });

    console.log("==============================");
    console.log("URL:", groupUrl);
    console.log("STATUS:", ensured.ok ? "✅ ok" : "❌ feed_not_rendered");
    console.log("Group:", groupName || "(unknown)");
    console.log("Posts:", posts.length);

    const rows = posts.map((p) => [
      groupUrl,
      groupName || "",
      p.postUrl || "",
      p.author || "",
      p.content || "",
      p.timeText || "",
      String(p.likes || 0),
      String(p.comments || 0),
      scrapedAt,
      nowISO(),
    ]);

    await appendRows(sheets, spreadsheetId, sheetName, rows);
    totalRows += rows.length;

    // optional notify
    const webhook = process.env.N8N_WEBHOOK_URL;
    if (webhook) {
      try {
        await fetch(webhook, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            groupUrl,
            groupName,
            postsCount: posts.length,
            status: ensured.ok ? "ok" : "feed_not_rendered",
            scrapedAt,
          }),
        });
      } catch (e) {
        console.log("Webhook warn:", e?.message || e);
      }
    }

    await sleep(1200 + Math.floor(Math.random() * 800));
  }

  console.log(`\n✅ Done. Appended rows: ${totalRows}`);

  await page.close();
  await browser.close();
}

function start() {
  const schedule = (process.env.CRON_SCHEDULE || "").trim();
  const runOnStart = String(process.env.RUN_ON_START || "true").toLowerCase() === "true";

  const runSafe = async () => {
    try {
      console.log("\n🚀 Job start", new Date().toISOString());
      await runOnce();
    } catch (e) {
      console.error("❌ Job error:", e?.message || e);
      if (e?.stack) console.error(e.stack);
    }
  };

  if (runOnStart) runSafe();

  if (schedule) {
    console.log("⏰ Cron enabled:", schedule);
    cron.schedule(schedule, runSafe, { timezone: process.env.TZ || "Asia/Bangkok" });
  } else {
    if (runOnStart) return;
    console.log("No CRON_SCHEDULE and RUN_ON_START=false => nothing to do.");
  }
}

start();
