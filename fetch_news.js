// 游戏资讯每日抓取脚本
// 用法: node fetch_news.js
// 功能: 从官网 RSS 和游戏媒体 RSS 抓取 10 家主流游戏厂商的最新资讯,
//       合并进 data/news.json(按 link 去重、保留 60 天),非中文条目自动翻译为中文,
//       再经 LLM 质量精筛(剔除与游戏无关的猎奇社会新闻、纯周边带货、无信源转述),
//       最后生成 index.html 静态网页。
//       页面渲染时还会把报道同一事件的多家媒体合并成一条, 其余来源折叠为「另外 N 家也报道了」。

const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const DATA_FILE = path.join(DATA_DIR, "news.json");
const HEALTH_FILE = path.join(DATA_DIR, "health.json"); // 各来源抓取健康状态
// 质量精筛判为低质的链接存这里: 被丢的条目下次还会被抓到, 不记住就会每天重复送 LLM
const REJECTED_FILE = path.join(DATA_DIR, "rejected.json");
const HTML_FILE = path.join(ROOT, "index.html");
const TEMPLATE_FILE = path.join(ROOT, "template.html");
const FEED_FILE = path.join(ROOT, "feed.xml");
const SITE_URL = "https://chichihehe.cc/game";
const KEEP_DAYS = 60; // 历史资讯保留天数
const MAX_PER_COMPANY = 50; // 每家公司最多保留条数
const FETCH_TIMEOUT = 12000; // 2026-12-09 由 20000 收紧: 配合缓存兜底后失败不再丢数据
const FETCH_CONCURRENCY = 5; // 同时抓取的来源数量上限
const FETCH_RETRIES = 1; // 单个来源失败后的重试次数(2026-12-09 由 2 收紧, 原最坏耗时 20s×3=60s)

// ---------- 增量抓取状态 ----------
// 每个源持久化 ETag / Last-Modified 与上次解析结果:
//   304 Not Modified → 直接复用上次条目, 省掉下载与解析(实测 22 源中 6 个支持, 304 快 5-12 倍)
//   请求失败/超时     → 用上次条目兜底, 避免单个挂掉的源让当天数据缺口
// 状态写在 .cache/(已 gitignore), CI 由 actions/cache 跨运行保留
//
// 缓存的是「解析后」的条目, 所以解析逻辑一旦变更, 旧缓存里的错误数据会被 304 继续复用:
// 2026-12-09 修了 parseFeed 的 CDATA link 后, Steam 仍因命中旧缓存而 20 条全丢。
// 因此状态文件带版本号, 解析逻辑变更时递增, 旧状态整体作废重建。
const FEED_STATE_VERSION = 2;
const FEED_STATE_FILE = path.join(ROOT, ".cache", "feed-state.json");
let feedState = {};
try {
  const raw = JSON.parse(fs.readFileSync(FEED_STATE_FILE, "utf8"));
  if (raw && raw.__v === FEED_STATE_VERSION && raw.feeds) {
    feedState = raw.feeds;
  } else if (raw && raw.__v !== undefined) {
    console.log(`增量状态版本不符(v${raw.__v} != v${FEED_STATE_VERSION}), 重新建立`);
  }
} catch { /* 首次运行无状态, 按全量处理 */ }
const feedStats = { notModified: 0, fetched: 0, fallback: 0 };
const FEED_CACHE_MAX = 150; // 单源缓存条目上限, 防止状态文件无限膨胀

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

// ---------- 目标厂商及关键词 ----------
// 关键词只保留"强词"(公司/子品牌/独占作品), 平台/商店词(Steam、Switch、PS5、Xbox、
// Game Pass 等)一律剔除: 多平台发售新闻里这些词必然出现, 会把同一条资讯同时错归给
// 任天堂/索尼/微软/Valve 四家。弱归属新闻宁可不收, 也不要错收。
// 2026-12-14: 由 10 家扩到 18 家, 并新增「其他」分组收录无厂商匹配的条目(见 OTHER_ID)。
const COMPANIES = [
  { id: "tencent", name: "腾讯游戏", en: "Tencent Games", keywords: ["Tencent", "腾讯", "Level Infinite", "TiMi Studio", "天美", "光子工作室", "WeGame", "王者荣耀", "Honor of Kings", "和平精英", "英雄联盟", "League of Legends", "Valorant", "无畏契约", "穿越火线", "三角洲行动", "Riot Games", "拳头游戏"] },
  { id: "netease", name: "网易游戏", en: "NetEase Games", keywords: ["NetEase", "网易", "梦幻西游", "大话西游", "第五人格", "Identity V", "逆水寒", "永劫无间", "Naraka", "蛋仔派对", "Marvel Rivals", "漫威争锋", "率土之滨", "燕云十六声"] },
  { id: "mihoyo", name: "米哈游", en: "HoYoverse", keywords: ["miHoYo", "HoYoverse", "米哈游", "Genshin", "原神", "Honkai", "崩坏", "Zenless", "绝区零", "Star Rail", "星穹铁道"] },
  { id: "nintendo", name: "任天堂", en: "Nintendo", keywords: ["Nintendo", "任天堂", "Zelda", "塞尔达", "Mario", "马力欧", "马里奥", "Pokémon", "宝可梦", "Metroid", "Kirby", "星之卡比", "Nintendo Direct", "直面会"] },
  { id: "sony", name: "索尼 PlayStation", en: "PlayStation", keywords: ["PlayStation Studios", "State of Play", "索尼", "Sony Interactive", "Ghost of Tsushima", "对马岛之魂", "God of War", "战神"] },
  { id: "xbox", name: "微软 Xbox", en: "Xbox", keywords: ["Xbox Game Studios", "微软", "Microsoft Gaming", "Phil Spencer", "Halo", "光环", "Forza", "极限竞速", "Gears of War", "战争机器"] },
  { id: "blizzard", name: "暴雪", en: "Blizzard", keywords: ["Blizzard", "暴雪", "Warcraft", "魔兽", "Diablo", "暗黑破坏神", "Overwatch", "守望先锋", "Hearthstone", "炉石传说", "StarCraft", "星际争霸"] },
  { id: "ea", name: "EA", en: "Electronic Arts", keywords: ["Electronic Arts", "EA Sports", "Apex Legends", "Battlefield", "战地", "The Sims", "模拟人生", "EA FC", "FIFA", "Need for Speed", "极品飞车"] },
  { id: "ubisoft", name: "育碧", en: "Ubisoft", keywords: ["Ubisoft", "育碧", "Assassin's Creed", "刺客信条", "Far Cry", "孤岛惊魂", "Rainbow Six", "彩虹六号", "The Division", "全境封锁"] },
  { id: "valve", name: "Valve", en: "Valve", keywords: ["Valve", "Steam Deck", "Half-Life", "半条命", "Dota", "Counter-Strike", "CS2", "反恐精英", "Portal", "传送门", "Team Fortress"] },
  // ---------- 2026-12-14 扩充 8 家 ----------
  // 起因: 实测 12-12 之后 191 条新条目里 187 条(97.9%)因不属原 10 家厂商被丢弃,
  // 页面内容停更。这 8 家是按被丢弃条目的实际厂商归属统计出来的(合计 37 条, 19.8%)。
  // 关键词只用「公司名 + 知名独占作品」, 不用容易误匹配的泛词(如单独的 "Epic"、"2K")。
  { id: "cdprojekt", name: "CD Projekt", en: "CD Projekt Red", keywords: ["CD Projekt", "CDPR", "The Witcher", "巫师", "Cyberpunk", "赛博朋克"] },
  { id: "taketwo", name: "Take-Two / R星", en: "Take-Two Interactive", keywords: ["Take-Two", "Rockstar", "R星", "GTA", "Grand Theft Auto", "Red Dead", "荒野大镖客", "2K Games", "Borderlands", "无主之地", "Civilization", "文明"] },
  { id: "sega", name: "Sega / 世嘉", en: "Sega", keywords: ["Sega", "世嘉", "Sonic", "索尼克", "Persona", "女神异闻录", "Yakuza", "如龙", "Total War", "全面战争", "Atlus", "阿特拉斯"] },
  { id: "capcom", name: "卡普空", en: "Capcom", keywords: ["Capcom", "卡普空", "Resident Evil", "生化危机", "Monster Hunter", "怪物猎人", "Street Fighter", "街头霸王", "Devil May Cry", "鬼泣"] },
  { id: "bandai", name: "万代南梦宫", en: "Bandai Namco", keywords: ["Bandai Namco", "万代南梦宫", "万代", "FromSoftware", "宫崎英高", "Elden Ring", "艾尔登法环", "Dark Souls", "黑魂", "Tekken", "铁拳", "Gundam", "高达"] },
  { id: "epic", name: "Epic Games", en: "Epic Games", keywords: ["Epic Games", "Fortnite", "堡垒之夜", "Unreal Engine", "虚幻引擎"] },
  { id: "squareenix", name: "Square Enix", en: "Square Enix", keywords: ["Square Enix", "史克威尔艾尼克斯", "Final Fantasy", "最终幻想", "Dragon Quest", "勇者斗恶龙", "Kingdom Hearts", "王国之心", "NieR", "尼尔"] },
  { id: "activision", name: "动视", en: "Activision", keywords: ["Activision", "动视", "Call of Duty", "使命召唤", "Warzone", "战区"] },
];

// 「其他」分组: 2026-12-14 新增。实测 12-12 之后 191 条新条目里 187 条不属任何目标厂商
// (中小厂商与独立游戏: Injustice 3、Eve Online、Phasmophobia、Crimson Desert 等),
// 关键词表追不全这类条目, 一律丢弃会让页面内容停更。故不再强制要求匹配厂商,
// 无匹配的条目归入「其他」分组展示。
const OTHER_ID = "other";
const OTHER_NAME = "其他厂商";
const OTHER_EN = "Other publishers";
// 「其他」是兜底分组, 供给远大于单个厂商(实测 150 条 vs 厂商最多 50 条), 单独给更高配额
const MAX_PER_OTHER = 150;

// 常用英文单词类关键词强制大小写敏感, 避免把普通词误判为厂商
// (如 "ea" 出现在普通文本中、"portal" 指门户网站)
const CASE_SENSITIVE = new Set(["EA", "Portal", "GTA"]);

// 匹配规则: 纯 ASCII 关键词加词边界(防 "Steam" 命中 "steampunk"、"CS2" 命中单词内部),
// CASE_SENSITIVE 中的词额外要求大小写一致; 中文关键词保持子串匹配
const COMPANY_REGEX = COMPANIES.map((c) => ({
  ...c,
  regexes: c.keywords.map((k) => {
    const ascii = /^[\x20-\x7e]+$/.test(k);
    const body = ascii ? `\\b${escapeRegExp(k)}\\b` : escapeRegExp(k);
    return new RegExp(body, CASE_SENSITIVE.has(k) ? "" : "i");
  }),
}));

// ---------- 资讯来源 ----------
// type=media: 需按关键词匹配厂商; 带 companyId: 直接归属该厂商
const SOURCES = [
  // 官网
  { name: "PlayStation Blog", url: "https://blog.playstation.com/feed/", type: "official", companyId: "sony" },
  { name: "Xbox Wire", url: "https://news.xbox.com/en-us/feed/", type: "official", companyId: "xbox" },
  { name: "Steam 官方新闻", url: "https://store.steampowered.com/feeds/news.xml", type: "official", companyId: "valve" },
  // 2026-12-09 移除 7 个必应资讯源:
  //   Bing 搜索 RSS 返回的不是新闻而是通用搜索结果——实测「腾讯游戏 新闻」返回腾讯网首页
  //   与腾讯视频频道, 「原神 新闻」返回空响应, 「暴雪 新闻」返回百度百科「暴」字释义。
  //   isJunkSearchResult 能正确过滤掉这些导航页, 于是 7 个源长期「抓到 10 条、入库 0 条」。
  //   国内厂商资讯已由中文媒体源充分覆盖(腾讯 50 / 网易 50 / 米哈游 30 / 暴雪 51 条),
  //   保留它们只是每天多发 7 次无效请求。
  // 游戏媒体
  { name: "IGN", url: "https://feeds.ign.com/ign/all", type: "media" },
  { name: "GameSpot", url: "https://www.gamespot.com/feeds/mashup/", type: "media" },
  { name: "Eurogamer", url: "https://www.eurogamer.net/feed", type: "media" },
  { name: "Gematsu", url: "https://www.gematsu.com/feed", type: "media" },
  { name: "PC Gamer", url: "https://www.pcgamer.com/rss/", type: "media" },
  { name: "Rock Paper Shotgun", url: "https://www.rockpapershotgun.com/feed", type: "media" },
  { name: "Nintendo Life", url: "https://www.nintendolife.com/feeds/news", type: "media" },
  { name: "机核", url: "https://www.gcores.com/rss", type: "media" },
  { name: "游研社", url: "https://www.yystv.cn/rss/feed", type: "media" },
  // 无 RSS, 直接抓新闻列表页 HTML
  { name: "3DM游戏网", url: "https://www.3dmgame.com/news/", type: "media", format: "html3dm" },
  { name: "游民星空", url: "https://www.gamersky.com/news/", type: "media", format: "htmlgamersky" },
  { name: "17173", url: "https://news.17173.com/", type: "media", format: "html17173" },
];

// 所有来源通用: 壁纸/图集类内容不算厂商资讯
function isGlobalJunk(item) {
  return /壁纸|图集|美图/.test(item.title);
}

// 所有来源通用: 只收 http(s) 链接, 防止被劫持/投毒的来源把 javascript: 等协议注入页面 href
function isSafeLink(link) {
  return /^https?:\/\//i.test(link);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 常见命名实体(2026-12-09 补): 原实现只认 6 个实体与数字实体, 数据里实测残留
// &hellip; 22 次、&eacute; 5 次、&nbsp; &ndash; &rsquo; 各若干, 会原样显示在页面上。
const NAMED_ENTITIES = {
  nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’",
  laquo: "«", raquo: "»", middot: "·", bull: "•",
  eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", ntilde: "ñ", uuml: "ü", ouml: "ö", auml: "ä",
  rarr: "→", larr: "←", harr: "↔", deg: "°", copy: "©", reg: "®", trade: "™",
  times: "×", divide: "÷", plusmn: "±", frac12: "½", prime: "′", Prime: "″",
};

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]{1,10});/g, (m, name) => {
      const v = NAMED_ENTITIES[name] || NAMED_ENTITIES[name.toLowerCase()];
      return v === undefined ? m : v;
    });
}

// 只解码命名实体, 用于清理历史数据: 那些条目是 decodeEntities 补全命名实体之前
// 解析入库的, summary 里残留 &hellip; &eacute; 等。不能直接再跑一遍 decodeEntities,
// 否则原文里字面的 &amp;lt; 会被二次解码成 <。
function decodeNamedEntitiesOnly(s) {
  return s.replace(/&([a-zA-Z][a-zA-Z0-9]{1,10});/g, (m, name) => {
    const v = NAMED_ENTITIES[name] || NAMED_ENTITIES[name.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function stripCdata(s) {
  const m = s.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return m ? m[1] : s;
}

function stripHtml(s) {
  return s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

// 解析日期, 兼容必应中文格式 "周五, 24 7月 2026 07:42:00 GMT"
function toDate(s) {
  s = s.trim();
  const cn = s.match(/(\d{1,2})\s*(\d{1,2})月\s*(\d{4})\s+(\d{1,2}:\d{2}:\d{2})/);
  if (cn) {
    const iso = `${cn[3]}-${String(cn[2]).padStart(2, "0")}-${String(cn[1]).padStart(2, "0")}T${cn[4]}${/GMT|UTC/i.test(s) ? "Z" : ""}`;
    const d = new Date(iso);
    return isNaN(d) ? null : d;
  }
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

// 简单容错 RSS/Atom 解析: 返回 [{title, link, date, summary}]
function parseFeed(xml) {
  const items = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks) {
    const titleM = b.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleM ? decodeEntities(stripHtml(stripCdata(titleM[1]))) : "";
    // RSS: <link>url</link> ; Atom: <link href="url" .../>
    // 2026-12-09 修复两处:
    //   1. 漏调 stripCdata — Steam 的 link 形如 <![CDATA[https://...]]>, 原样保留会被
    //      isSafeLink(要求 ^https?://) 过滤, 导致 Steam 官方新闻 20 条全部丢失
    //   2. Atom 常有多个 link 且 rel="self"(feed 自身) 排在前面, 直接取第一个会拿到
    //      feed 地址而非文章链接, 故优先取 rel="alternate"
    let link = "";
    const altM = b.match(/<link[^>]*\brel="alternate"[^>]*>/i);
    const tagM =
      altM ||
      b.match(/<link([^>]*?)\/?>([\s\S]*?)<\/link>/i) ||
      b.match(/<link([^>]*?)\/>/i);
    if (tagM) {
      const attrs = tagM[1] || tagM[0];
      const hrefM = attrs.match(/href\s*=\s*"([^"]+)"/i);
      link = hrefM
        ? decodeEntities(stripCdata(hrefM[1].trim()))
        : decodeEntities(stripCdata((tagM[2] || "").trim()));
    }
    const dateM =
      b.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i) ||
      b.match(/<published[^>]*>([\s\S]*?)<\/published>/i) ||
      b.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i) ||
      b.match(/<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i);
    const date = dateM ? toDate(stripCdata(dateM[1])) : null;
    const sumM =
      b.match(/<description[^>]*>([\s\S]*?)<\/description>/i) ||
      b.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i) ||
      b.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i);
    const summary = sumM ? decodeEntities(stripHtml(stripCdata(sumM[1]))).slice(0, 200) : "";
    if (title && link) {
      items.push({ title, link, date: date && !isNaN(date) ? date.toISOString() : null, summary });
    }
  }
  return items;
}

// 3DM 新闻列表页抓取: 文章链接形如 /news/202607/3949168.html
// 列表页无日期, 从 URL 的 YYYYMM 提取年月: 当月文章视为新文章(入库时取抓取时间),
// 更早月份的取该月 1 号, 避免旧闻被兜底时间顶到"今日最新"
function parse3dm(html) {
  const items = [];
  const seen = new Set();
  const re = /<a\s+href="(https:\/\/www\.3dmgame\.com\/news\/(\d{4})(\d{2})\/\d+\.html)"[^>]*>([\s\S]*?)<\/a>/g;
  const nowYm = new Date().getUTCFullYear() * 100 + (new Date().getUTCMonth() + 1);
  let m;
  while ((m = re.exec(html)) !== null) {
    const link = m[1];
    const title = decodeEntities(stripHtml(m[4])).trim();
    if (seen.has(link) || title.length < 4) continue;
    seen.add(link);
    const ym = Number(m[2]) * 100 + Number(m[3]);
    const date = ym >= nowYm ? null : new Date(Date.UTC(Number(m[2]), Number(m[3]) - 1, 1)).toISOString();
    items.push({ title, link, date, summary: "" });
  }
  return items;
}

// 游民星空新闻列表页抓取: 每条 <li> 内含 class="tt" 的标题链接和 <div class="time">2026-08-31 14:49</div>
function parseGamersky(html) {
  const items = [];
  const seen = new Set();
  const re = /<li>[\s\S]*?<a\s+class="tt"\s+href="(https:\/\/www\.gamersky\.com\/news\/\d{6}\/\d+\.shtml)"[^>]*\stitle="([^"]*)"[\s\S]*?<\/li>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const link = m[1];
    const title = decodeEntities(m[2]).trim();
    if (seen.has(link) || title.length < 4) continue;
    seen.add(link);
    const timeM = m[0].match(/<div class="time">(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/);
    const date = timeM ? new Date(`${timeM[1]}T${timeM[2]}:00+08:00`).toISOString() : null;
    items.push({ title, link, date, summary: "" });
  }
  return items;
}

// 17173 新闻列表页抓取: 链接形如 //news.17173.com/content/07242026/182242404.shtml
// URL 中 MMDDYYYY/HHMMSS 即发布时间
function parse17173(html) {
  const items = [];
  const seen = new Set();
  const re = /<a\s+href="(\/\/news\.17173\.com\/content\/(\d{2})(\d{2})(\d{4})\/(\d{2})(\d{2})(\d{2})\d*\.shtml)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const link = "https:" + m[1];
    const title = decodeEntities(stripHtml(m[8])).trim();
    if (seen.has(link) || title.length < 4) continue;
    seen.add(link);
    // 2026-12-09 修复: 原用 new Date(y, m, d, h, mi, s) 按本地时区解析, 而 URL 里是北京时间。
    // CI 与服务器都是 UTC, 会整体偏 8 小时。显式按 +08:00 解析。
    const d = new Date(`${m[4]}-${m[2]}-${m[3]}T${m[5]}:${m[6]}:${m[7]}+08:00`);
    items.push({ title, link, date: isNaN(d) ? null : d.toISOString(), summary: "" });
  }
  return items;
}

async function fetchFeed(source) {
  const cached = feedState[source.url];
  const headers = {
    "User-Agent": UA,
    Accept: "application/rss+xml,application/xml,text/xml,text/html,*/*",
    "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
  };
  if (cached && cached.etag) headers["If-None-Match"] = cached.etag;
  if (cached && cached.lastModified) headers["If-Modified-Since"] = cached.lastModified;

  let lastErr;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * attempt));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
    try {
      const res = await fetch(source.url, { headers, signal: ctrl.signal, redirect: "follow" });
      // 304: 源内容未变, 直接复用上次解析结果
      if (res.status === 304 && cached && cached.items) {
        feedStats.notModified++;
        return cached.items;
      }
      if (!res.ok) throw new Error("HTTP " + res.status);
      const body = await res.text();
      let items;
      if (source.format === "html3dm") items = parse3dm(body);
      else if (source.format === "htmlgamersky") items = parseGamersky(body);
      else if (source.format === "html17173") items = parse17173(body);
      else items = parseFeed(body);
      feedState[source.url] = {
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
        items: items.slice(0, FEED_CACHE_MAX),
      };
      feedStats.fetched++;
      return items;
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  // 全部尝试失败: 有上次结果就兜底, 不让单个挂掉的源造成数据缺口
  if (cached && cached.items && cached.items.length) {
    feedStats.fallback++;
    console.log(`[WARN] ${source.name} 抓取失败(${lastErr.message}), 沿用上次 ${cached.items.length} 条`);
    return cached.items;
  }
  throw lastErr;
}

// 带并发上限的并行映射, 结果顺序与输入一致
async function mapLimit(list, limit, fn) {
  const results = new Array(list.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, list.length) }, async () => {
      while (i < list.length) {
        const idx = i++;
        results[idx] = await fn(list[idx]);
      }
    })
  );
  return results;
}

// ---------- 翻译: 非中文标题/摘要 -> 中文 ----------
// 主用阿里云百炼 qwen-mt-plus(密钥经 DASHSCOPE_API_KEY 环境变量注入,
// GitHub Actions 中配置为 repo secret, 代码不落盘密钥); 无密钥或失败时
// 回退谷歌免费端点(gtx 与 dict-chrome-ex 互备, 需 350ms 限流防 429)。
// 译文以 titleZh/summaryZh 写入数据文件持久缓存, 已有译文的条目不会重复请求
// 2026-12-09: qwen-mt-turbo 已于 2026-10-10 下线(官方现仅提供 mt-plus/flash/lite),
// 此前 CI 每天 4 次 HTTP 404 后全部回退谷歌限流端点, 74 段文本串行耗时 34s。
const TRANSLATE_BATCH = 20; // 每次请求合并的文本条数
const TRANSLATE_INTERVAL = 350; // 谷歌免费端点相邻请求的最小间隔, 防限流
const TRANSLATE_MODEL = "qwen-mt-plus";

function needsTranslation(s) {
  return !!s && !/[一-鿿]/.test(s);
}

// 百炼批量翻译: 多条文本编号合并为一个请求, 按编号解析译文
async function translateViaBailian(texts) {
  const key = process.env.DASHSCOPE_API_KEY;
  if (!key) return null;
  const numbered = texts.map((t, i) => `${i + 1}. ${t}`).join("\n");
  const res = await fetch("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    // qwen-mt 不支持 system 角色, 指令并入 user 消息
    body: JSON.stringify({
      model: TRANSLATE_MODEL,
      messages: [{ role: "user", content: "Translate each numbered line below into Simplified Chinese. Keep the numbering format (one line per input line, same order). Output ONLY the numbered translations.\n\n" + numbered }],
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const data = await res.json();
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!content) throw new Error("空响应");
  // 按 "1. xxx" 编号行解析回原文顺序; 行数或编号不匹配则视为失败走回退
  const lines = content.split("\n").map((l) => l.trim()).filter(Boolean);
  const out = new Array(texts.length).fill(null);
  let matched = 0;
  for (const l of lines) {
    const m = l.match(/^(\d+)[.、:：\)]?\s*(.+)$/);
    if (!m) continue;
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < texts.length && !out[idx]) { out[idx] = m[2].trim(); matched++; }
  }
  if (matched < texts.length) throw new Error(`编号解析 ${matched}/${texts.length}`);
  return out;
}

let lastTranslateAt = 0;
async function throttledFetch(url, opts) {
  const wait = lastTranslateAt + TRANSLATE_INTERVAL - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastTranslateAt = Date.now();
  return fetch(url, opts);
}

async function translateViaGoogle(texts) {
  const out = [];
  for (const t of texts) {
    const url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=" + encodeURIComponent(t);
    const res = await throttledFetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    out.push((data[0] || []).map((seg) => seg[0]).join("") || t);
  }
  return out;
}

// 备用端点: 谷歌词典扩展所用, 对数据中心 IP 更宽容, 响应为 {sentences:[{trans}]}
let gtxBlocked = false;
// 各翻译通道处理的文本量统计, 汇入最终日志便于排查通道故障
const translateStats = { bailian: 0, google: 0, googleDict: 0 };
async function translateViaGoogleDict(texts) {
  const out = [];
  for (const t of texts) {
    const url = "https://clients5.google.com/translate_a/single?dj=1&dt=t&client=dict-chrome-ex&sl=auto&tl=zh-CN&q=" + encodeURIComponent(t);
    const res = await throttledFetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    out.push((data.sentences || []).map((s) => s.trans || "").join("") || t);
  }
  return out;
}

async function translateChunk(texts) {
  // 主通道: 百炼(需密钥, 支持批量, 质量好); 失败回退谷歌免费端点
  try {
    const out = await translateViaBailian(texts);
    if (out) { translateStats.bailian += texts.length; return out; }
  } catch (e) {
    console.log(`[WARN] 百炼翻译失败回退谷歌: ${e.message}`);
  }
  if (!gtxBlocked) {
    try {
      const out = await translateViaGoogle(texts);
      translateStats.google += texts.length;
      return out;
    } catch (e) {
      if (/HTTP 40[03]|HTTP 429/.test(e.message)) gtxBlocked = true; // 端点被限流, 后续直接走备用端点
    }
  }
  try {
    const out = await translateViaGoogleDict(texts);
    translateStats.googleDict += texts.length;
    return out;
  } catch {
    return null;
  }
}

async function translateItems(items) {
  const tasks = [];
  for (const it of items) {
    if (needsTranslation(it.title) && !it.titleZh) tasks.push([it, "titleZh", it.title]);
    if (needsTranslation(it.summary) && !it.summaryZh) tasks.push([it, "summaryZh", it.summary]);
  }
  if (!tasks.length) return;
  let ok = 0;
  // 串行处理: 免费接口按请求次数限流, 并发只会更快触发 403/429
  for (let i = 0; i < tasks.length; i += TRANSLATE_BATCH) {
    const chunk = tasks.slice(i, i + TRANSLATE_BATCH);
    const out = await translateChunk(chunk.map((t) => t[2]));
    if (out) chunk.forEach((t, j) => {
      if (out[j] && out[j] !== t[2]) { t[0][t[1]] = out[j]; ok++; }
    });
  }
  console.log(`翻译完成 ${ok}/${tasks.length} 段文本(百炼 ${translateStats.bailian}, 谷歌 ${translateStats.google}, 谷歌词典 ${translateStats.googleDict}; 失败条目保留原文)`);
}

// ---------- LLM 信息质量精筛 ----------
// 抓取阶段只能按关键词判断「有没有提到厂商」，判不出「这条值不值得看」：
// 猎奇社会新闻（玩家把女儿留在排队队伍被捕）、纯周边带货（乐高套装）、无信源传闻
// 都能通过关键词关卡混进来。这里让模型逐条判断相关性、低价值与信息增量，过滤后再入库。
const QUALITY_MODEL = "qwen-plus";
const QUALITY_BATCH = 10;
const QUALITY_CONCURRENCY = 3;

const QUALITY_PROMPT = `你是游戏资讯编辑。输入是带编号（1 到 N）的游戏新闻列表，请逐条判断并输出 JSON 数组，每个元素为：
{"index": number, "is_game_related": boolean, "is_low_value": boolean, "score": number}

- index: 该条资讯在输入中的编号（从 1 开始），必须原样回填
- is_game_related: 是否与电子游戏本身直接相关（游戏作品、厂商、主机硬件、行业并购、电竞赛事）。纯玩家社会新闻、周边商品带货、与游戏无关的明星八卦、泛科技新闻都算 false
- is_low_value: 是否为低价值内容：猎奇社会新闻、标题党、无信源传闻、玩家纠纷、纯玩梗、二手转述且无新增信息
- score: 1-5 信息增量评分（5=官方重大发布/独占消息/权威确认，4=有实质新内容，3=常规资讯，2=边角料，1=基本没有信息量）

硬性要求：
1. 输出条数必须与输入条数完全一致，不得合并、省略任何一条
2. index 必须唯一，且与输入编号一一对应
3. 只输出 JSON 数组，不要任何解释文字`;

function extractJsonArray(text) {
  const cleaned = String(text || "").replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
  try {
    const p = JSON.parse(cleaned);
    if (Array.isArray(p)) return p;
  } catch {}
  const m = cleaned.match(/\[[\s\S]*\]/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

async function classifyQualityBatch(batch, key) {
  const list = batch.map((it, i) => {
    const zh = it.titleZh || it.title;
    const sum = (it.summaryZh || it.summary || "").slice(0, 160);
    return `${i + 1}. [${it.source}] ${zh}${sum ? "\n摘要：" + sum : ""}`;
  }).join("\n\n");

  const res = await fetch("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: QUALITY_MODEL,
      messages: [
        { role: "system", content: QUALITY_PROMPT },
        { role: "user", content: `游戏资讯列表（共 ${batch.length} 条，编号 1-${batch.length}）：\n\n${list}` },
      ],
      temperature: 0.1,
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const data = await res.json();
  const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
  const parsed = extractJsonArray(content);
  if (!parsed) throw new Error("返回非 JSON 数组");
  return parsed;
}

/**
 * 按 LLM 判定过滤条目。接口不可用或整批失败时原样保留，
 * 绝不因为筛选把站点搞空（这类站点宁可多几条也不要白屏）。
 * @returns {{kept: Array, dropped: Array}}
 */
async function filterByQuality(items) {
  const key = process.env.DASHSCOPE_API_KEY;

  // 只有「还没被判定过」的条目才送 LLM：qualityScore 是数字说明上一轮已经判过并保留。
  // 不这样做的话每天都要对 60 天窗口内的全量条目重复请求，成本随数据量线性增长。
  const pending = items.filter((it) => typeof it.qualityScore !== "number");
  const decided = items.filter((it) => typeof it.qualityScore === "number");
  if (!key || !pending.length) {
    console.log(`质量精筛跳过（${key ? "无待判定条目" : "无 DASHSCOPE_API_KEY"}），保留 ${items.length} 条`);
    return { kept: items, dropped: [] };
  }

  const verdicts = new Array(pending.length).fill(null);
  const tasks = [];
  for (let i = 0; i < pending.length; i += QUALITY_BATCH) {
    tasks.push({ offset: i, batch: pending.slice(i, i + QUALITY_BATCH), no: tasks.length + 1 });
  }

  const runTask = async ({ offset, batch, no }) => {
    try {
      const parsed = await classifyQualityBatch(batch, key);
      const used = new Set();
      for (const e of parsed) {
        const n = Number(e && e.index);
        if (!Number.isInteger(n) || n < 1 || n > batch.length) continue;
        const pos = n - 1;
        if (used.has(pos)) continue;
        used.add(pos);
        verdicts[offset + pos] = e;
      }
      const miss = batch.length - used.size;
      if (miss > 0) console.log(`[质量] 批次 ${no} 有 ${miss} 条未返回判定，按保留处理`);
    } catch (e) {
      console.log(`[质量] 批次 ${no} 失败，该批全部保留: ${e.message}`);
    }
  };

  // 串行太慢(qwen-plus 单批约 40-50s)，跑批并发但要控制，避免触发限流
  for (let i = 0; i < tasks.length; i += QUALITY_CONCURRENCY) {
    await Promise.all(tasks.slice(i, i + QUALITY_CONCURRENCY).map(runTask));
  }

  const kept = [...decided]; // 上轮已判定为合格的直接保留
  const dropped = [];
  pending.forEach((it, i) => {
    const v = verdicts[i];
    if (!v) { kept.push(it); return; } // 没拿到判定的保留，不冒险
    const offTopic = v.is_game_related === false;
    const lowValue = v.is_low_value === true;
    const score = typeof v.score === "number" ? v.score : 3;
    // 与游戏无关的一律丢（购物促销、周边商品、玩家八卦）；
    // 低价值但仍有信息量的保留（实测 20 条样本里，"模拟器已能启动""新作泄露"被判
    // low_value 但 score=3，直接丢会误杀，所以要求同时 score<=2 才丢）
    if (offTopic || (lowValue && score <= 2)) {
      it._dropReason = offTopic ? "non-game" : "low-value";
      dropped.push(it);
      return;
    }
    // 一定写成数字: 用 null 的话下轮会被判成「没判定过」再次送 LLM
    it.qualityScore = score;
    kept.push(it);
  });

  const byReason = {};
  for (const d of dropped) byReason[d._dropReason] = (byReason[d._dropReason] || 0) + 1;
  console.log(`质量精筛：待判定 ${pending.length} 条（另有 ${decided.length} 条上轮已判定）→ 保留 ${kept.length}，丢弃 ${dropped.length} ${JSON.stringify(byReason)}`);
  for (const d of dropped.slice(0, 6)) {
    console.log(`  丢弃[${d._dropReason}] ${(d.titleZh || d.title).slice(0, 52)}`);
  }
  return { kept, dropped };
}

function matchCompanies(text) {
  const hits = [];
  for (const c of COMPANY_REGEX) {
    if (c.regexes.some((r) => r.test(text))) hits.push(c.id);
  }
  return hits;
}

function loadData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return { updatedAt: null, items: [] };
  }
}

function saveData(data) {
  saveJson(DATA_FILE, data);
}

function saveJson(file, obj) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
}

// ---------- 同题去重 ----------
// 多家媒体常报道同一条新闻(尤其英文媒体互相编译), 渲染时按标题相似度合并为一组,
// 主条目正常展示, 其余来源折叠成"其他来源"链接。数据文件保持原始条目不变。
// 分词前先归一化别名, 提升同题命中率(如 "战地风云6" 与 "战地6")
const TITLE_ALIASES = [
  [/战地风云/g, "战地"],
  ["over the hill", "越过山丘"],
];
const TITLE_STOPWORDS = /[的了在是和与对为就都而也或被把让使称]/g;
// 发售预告类标题的模板词("将于8月20日登陆/发售"), 不剥离的话两条无关新游预告
// 会因共享模板词被误并
const TITLE_BOILERPLATE = /[将于年月日号发售推出登陆定档官宣正确定]/g;
const EN_STOPWORDS = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are", "was", "will", "its", "it", "this", "that", "from", "at", "by", "as", "be", "your", "you"]);

function titleTokens(title) {
  let s = String(title || "").toLowerCase();
  for (const [re, to] of TITLE_ALIASES) s = s.replace(re, to);
  s = s.replace(/[《》「」『』【】\[\]()（）{}<>：:，,。.！!？?；;、·—~\-_|\\/"'“”‘’…\s]/g, "");
  s = s.replace(TITLE_STOPWORDS, "").replace(TITLE_BOILERPLATE, "");
  const tokens = new Set();
  for (const w of s.match(/[a-z0-9]+/g) || []) if (!EN_STOPWORDS.has(w)) tokens.add(w);
  for (const ch of s.replace(/[a-z0-9]/g, "")) tokens.add(ch); // 中文按单字, 对改写标题更宽容
  return tokens;
}

function isSameStory(a, b) {
  // 时间相距过远的不合并, 避免把几周后的跟进报道误并
  if (a.date && b.date && Math.abs(new Date(a.date) - new Date(b.date)) > 72 * 3600e3) return false;
  const A = titleTokens(a.titleZh || a.title);
  const B = titleTokens(b.titleZh || b.title);
  if (A.size < 5 || B.size < 5) return false;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  const ratio = inter / Math.min(A.size, B.size);

  // 占比与绝对数量同时达标: 短标题剥离模板词后剩不了几个 token, 防止个别巧合命中
  //
  // 2026-11-10 试过用「书名号里的游戏名」放宽到 inter>=4 && ratio>=0.3:
  // 449 条里新增 7 组合并, 其中 3 组是误合并(同游戏的不同事件——
  // 无限大 PC 配置 vs 定档、守望先锋新赛季 vs 通行证改版、1666 vs 刺客信条)。
  // 收紧到 inter>=7 && ratio>=0.4 仍误合并 2 组, 说明「游戏名 + 字符重叠」
  // 区分不了同游戏的不同事件, 故保持原阈值: 宁可漏合并, 不要把不同事件揉成一条。
  return inter >= 3 && ratio >= 0.45;
}

// 输入需按时间降序; 代表条目优先选原文为中文的(可读性好于机翻)
function groupByStory(items) {
  const groups = [];
  for (const it of items) {
    let placed = false;
    for (const g of groups) {
      if (isSameStory(g[0], it)) { g.push(it); placed = true; break; }
    }
    if (!placed) groups.push([it]);
  }
  return groups.map((g) => {
    const zhIdx = g.findIndex((x) => !x.titleZh);
    const repIdx = zhIdx >= 0 ? zhIdx : 0;
    return { item: g[repIdx], others: g.filter((_, i) => i !== repIdx) };
  });
}

// ---------- 生成网页 ----------
// health: 本次抓取的来源健康状态(见 main), 失败来源在页脚标注, 避免来源静默失效
function renderHtml(data, health) {
  const byCompany = {};
  for (const c of COMPANIES) byCompany[c.id] = [];
  byCompany[OTHER_ID] = []; // 无归属条目的兜底分组
  for (const it of data.items) {
    const comps = it.companies || [];
    if (!comps.length) {
      byCompany[OTHER_ID].push(it);
      continue;
    }
    for (const cid of comps) {
      if (byCompany[cid]) byCompany[cid].push(it);
    }
  }
  for (const cid of Object.keys(byCompany)) {
    byCompany[cid].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  }

  // 2026-12-09 补上单引号转义: 与 renderRss 的 escXml 保持一致。
  // 当前所有用法都在双引号属性或文本节点里, 不可利用, 但一旦有人改用单引号属性就会成为 XSS 入口。
  const esc = (s) =>
    String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  const fmtDate = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
  };

  // ---------- 今日最新: 最近 24 小时, 不足 10 条放宽到 48 小时 ----------
  const companyName = Object.fromEntries(COMPANIES.map((c) => [c.id, c.name]));
  const now = Date.now();
  const recent = data.items
    .filter((it) => it.date && now - new Date(it.date).getTime() <= 48 * 3600e3)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const todayItems = recent.filter((it) => now - new Date(it.date).getTime() <= 24 * 3600e3);
  const today = todayItems.length >= 10 ? todayItems : recent;
  // 相对时间: 1 小时内显示分钟, 1 天内显示小时, 7 天内显示天数, 更早显示日期; 悬停看完整时间
  const relTime = (iso) => {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const diff = now - d.getTime();
    if (diff < 0) return fmtDate(iso);
    const min = Math.floor(diff / 60e3);
    if (min < 1) return "刚刚";
    if (min < 60) return `${min} 分钟前`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} 小时前`;
    const day = Math.floor(hr / 24);
    if (day < 7) return `${day} 天前`;
    return fmtDate(iso);
  };
  const fmtFull = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  };
  const isNew = (it) => it.date && now - new Date(it.date).getTime() <= 24 * 3600e3;
  // 单条资讯渲染: showTime 时附带厂商标签(用于"今日最新"混排); 服务端先按构建时间生成
  // 相对时间和 NEW 标记(无 JS 时的兜底), li 上的 data-time 供前端实时重算;
  // others 为同题合并时被折叠的其他来源
  const renderItem = (it, showTime, others) => {
    const seen = new Set();
    const altLinks = [];
    for (const o of others || []) {
      if (seen.has(o.source)) continue; // 同一来源的多条合并显示一次
      seen.add(o.source);
      altLinks.push(`<a href="${esc(o.link)}" target="_blank" rel="noopener">${esc(o.source)}</a>`);
    }
    return `
        <li class="news-item" data-time="${it.date || ""}">
          <a href="${esc(it.link)}" target="_blank" rel="noopener"${it.titleZh ? ` title="${esc(it.title)}"` : ""}>${esc(it.titleZh || it.title)}</a>${isNew(it) ? `<span class="new-badge">NEW</span>` : ""}
          <div class="meta">${it.date ? `<span class="time" title="${esc(fmtFull(it.date))}">${relTime(it.date)}</span>` : ""}<span class="source">${esc(it.source)}</span>${
            showTime ? (it.companies || []).map((cid) => `<span class="tag">${esc(companyName[cid] || cid)}</span>`).join("") : ""
          }${altLinks.length ? `<span class="alt">另外 ${altLinks.length} 家也报道了：${altLinks.join(" · ")}</span>` : ""}</div>
          ${it.summary || it.summaryZh ? `<p class="summary">${esc(it.summaryZh || it.summary)}</p>` : ""}
        </li>`;
  };

  // 今日最新默认只展示前 TODAY_VISIBLE 组, 其余折叠, 想看再点开; 同题多来源合并为一组
  const TODAY_VISIBLE = 10;
  const todayGroups = groupByStory(today);
  const todayHead = todayGroups.slice(0, TODAY_VISIBLE).map((g) => renderItem(g.item, true, g.others)).join("");
  const todayRest = todayGroups.slice(TODAY_VISIBLE);
  const todayList = todayGroups.length
    ? `<ul class="cards">${todayHead}</ul>` +
      (todayRest.length
        ? `<details class="more"><summary>展开其余 ${todayRest.length} 条</summary><ul class="cards">${todayRest.map((g) => renderItem(g.item, true, g.others)).join("")}</ul></details>`
        : "")
    : `<p class="empty">最近 48 小时暂无新资讯</p>`;
  const todaySection = `
      <section class="company today" id="today">
        <h2><span class="badge">★</span> 今日最新 <small>最近更新按时间混排</small></h2>
        ${todayList}
      </section>`;

  // 每家厂商默认展示前 VISIBLE_COUNT 组, 其余折叠, 避免页面过长; 分组结果同时供侧边导航计数
  // 「其他」分组作为兜底放在最后
  const SECTIONS = [...COMPANIES, { id: OTHER_ID, name: OTHER_NAME, en: OTHER_EN }];
  const companyGroups = {};
  for (const c of SECTIONS) companyGroups[c.id] = groupByStory(byCompany[c.id]);
  const VISIBLE_COUNT = 5;
  const sections = SECTIONS.map((c, idx) => {
    const groups = companyGroups[c.id];
    const head = groups.slice(0, VISIBLE_COUNT).map((g) => renderItem(g.item, false, g.others)).join("");
    const rest = groups.slice(VISIBLE_COUNT);
    const list = groups.length
      ? `<ul class="cards">${head}</ul>` +
        (rest.length
          ? `<details class="more"><summary>展开其余 ${rest.length} 条</summary><ul class="cards">${rest.map((g) => renderItem(g.item, false, g.others)).join("")}</ul></details>`
          : "")
      : `<p class="empty">暂无可匹配的资讯</p>`;
    return `
      <section class="company" id="${c.id}">
        <h2><span class="badge">${String(idx + 1).padStart(2, "0")}</span> ${esc(c.name)} <small>${esc(c.en)} · ${groups.length} 条</small></h2>
        ${list}
      </section>`;
  }).join("\n");

  // 桌面宽屏下 nav 渲染为侧边栏, 各链接附带条数角标(小屏由 CSS 隐藏)
  const nav = `<a href="#today">今日最新<span class="count">${todayGroups.length}</span></a>` +
    SECTIONS.map((c) => `<a href="#${c.id}">${esc(c.name)}<span class="count">${companyGroups[c.id].length}</span></a>`).join("") +
    `<input class="search" id="q" type="search" placeholder="搜索资讯…" aria-label="搜索资讯">`;
  const updatedAt = data.updatedAt
    ? new Date(data.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
    : "从未更新";

  // 动态内容注入 template.html 骨架; 函数式替换避免替换串中的 $& 等被解释
  const failedSrc = (health || []).filter((h) => h.status !== "ok");
  const healthNote = health && health.length
    ? failedSrc.length
      ? ` · 来源 ${health.length - failedSrc.length}/${health.length} 正常, 失败: ${failedSrc.map((h) => esc(h.name)).join("、")}`
      : ` · 来源 ${health.length}/${health.length} 正常`
    : "";
  return fs
    .readFileSync(TEMPLATE_FILE, "utf8")
    .replace("__UPDATED_ISO__", () => data.updatedAt || "")
    .replace("__UPDATED_TEXT__", () => updatedAt)
    .replace("__KEEP_DAYS__", () => String(KEEP_DAYS))
    .replace("__SOURCE_HEALTH__", () => healthNote)
    .replace("__NAV__", () => nav)
    .replace("__MAIN__", () => todaySection + "\n" + sections);
}

// ---------- 生成 RSS ----------
// 输出最新 60 条供阅读器订阅; 与 index.html 同步更新
function renderRss(data) {
  const escXml = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  const companyName = Object.fromEntries(COMPANIES.map((c) => [c.id, c.name]));
  const items = data.items
    .filter((it) => it.date)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
    .slice(0, 60)
    .map((it) => {
      const comps = it.companies || [];
      const compLabel = comps.length ? comps.map((cid) => companyName[cid] || cid).join(", ") : OTHER_NAME;
      const desc = [it.summaryZh || it.summary, `来源: ${it.source}`, `厂商: ${compLabel}`]
        .filter(Boolean)
        .join(" | ");
      return `    <item>
      <title>${escXml(it.titleZh || it.title)}</title>
      <link>${escXml(it.link)}</link>
      <guid isPermaLink="false">${escXml(it.link)}</guid>
      <pubDate>${new Date(it.date).toUTCString()}</pubDate>
      <description>${escXml(desc)}</description>
    </item>`;
    })
    .join("\n");
  const lastBuild = data.updatedAt ? new Date(data.updatedAt).toUTCString() : new Date().toUTCString();
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>每日游戏资讯 · 十八家厂商</title>
    <link>${SITE_URL}/</link>
    <description>腾讯游戏、网易游戏、米哈游、任天堂、索尼 PlayStation、微软 Xbox、暴雪、EA、育碧、Valve、CD Projekt、Take-Two / R星、Sega / 世嘉、卡普空、万代南梦宫、Epic Games、Square Enix、动视等十八家厂商最新动态, 每天自动更新</description>
    <language>zh-CN</language>
    <lastBuildDate>${lastBuild}</lastBuildDate>
${items}
  </channel>
</rss>
`;
}

// ---------- 主流程 ----------
async function main() {
  const data = loadData();
  // 清理历史数据里残留的命名实体: 这些条目是 decodeEntities 补全命名实体之前
  // 解析入库的, 摘要里还留着 &hellip; &eacute; 等原文(实测 28 条)。
  for (const it of data.items) {
    for (const f of ["title", "summary", "titleZh", "summaryZh"]) {
      if (it[f]) it[f] = decodeNamedEntitiesOnly(it[f]);
    }
  }
  // 已被质量精筛判为低质的链接，不再重复收录（否则每天都要重新抓、重新判定）
  let rejected = {};
  try { rejected = JSON.parse(fs.readFileSync(REJECTED_FILE, "utf8")).links || {}; } catch {}
  // 清理历史数据里的噪音(与新增条目同一套过滤规则)
  const mediaNames = new Set(SOURCES.filter((s) => s.type === "media").map((s) => s.name));
  mediaNames.add("3DM厂商新闻"); // 已下线来源的历史数据同样按媒体规则重算
  const beforeClean = data.items.length;
  data.items = data.items.filter((it) => {
    if (!isSafeLink(it.link)) return false;
    // 媒体来源: 关键词表调整后(剔除平台词)重算归属, 洗掉历史上"提到 Switch/PS5 就算
    // 任天堂/索尼新闻"的错配。2026-12-14 起不再删除无归属条目, 它们归入「其他」分组。
    if (mediaNames.has(it.source)) {
      if (isGlobalJunk(it)) return false;
      it.companies = matchCompanies(it.title + " " + (it.summary || ""));
    }
    return true;
  });
  if (data.items.length < beforeClean) console.log(`清理历史噪音 ${beforeClean - data.items.length} 条`);
  const existing = new Map(data.items.map((it) => [it.link, it]));
  let added = 0;

  // 并发抓取所有来源(上限 FETCH_CONCURRENCY), 再按来源顺序统一处理, 保证去重结果稳定
  // health 记录每个来源的成败与条数, 落盘 data/health.json 并渲染到页脚, 来源失效不再静默
  const health = [];
  const fetched = await mapLimit(SOURCES, FETCH_CONCURRENCY, async (src) => {
    try {
      const items = await fetchFeed(src);
      console.log(`[OK] ${src.name}: ${items.length} 条`);
      health.push({ name: src.name, status: "ok", count: items.length });
      return { src, items };
    } catch (e) {
      console.log(`[FAIL] ${src.name}: ${e.message}`);
      health.push({ name: src.name, status: "fail", error: e.message });
      return { src, items: [] };
    }
  });

  for (const { src, items } of fetched) {
    for (const it of items) {
      if (!isSafeLink(it.link)) continue;
      if (rejected[it.link]) continue; // 已判定为低质，跳过
      if (isGlobalJunk(it)) continue;
      const text = it.title + " " + it.summary;
      // 2026-12-14 起不再丢弃无厂商匹配的条目, companies 为空数组即归入「其他」分组
      const companies = src.companyId ? [src.companyId] : matchCompanies(text);
      const key = it.link;
      if (existing.has(key)) {
        // 已有条目: 合并新匹配到的厂商
        const old = existing.get(key);
        for (const cid of companies) if (!old.companies.includes(cid)) old.companies.push(cid);
        continue;
      }
      const rec = { ...it, date: it.date || new Date().toISOString(), source: src.name, companies };
      existing.set(key, rec);
      added++;
    }
  }

  // 清理过期
  const cutoff = Date.now() - KEEP_DAYS * 86400e3;
  let all = [...existing.values()].filter((it) => !it.date || new Date(it.date).getTime() >= cutoff);
  all.sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  // 翻译非中文条目(结果写入条目字段, 随数据文件持久缓存)
  await translateItems(all);

  // 质量精筛: 过滤与游戏无关的猎奇内容、纯周边带货、无信源的低价值转述
  // 放在翻译之后(用中文标题判断更准), 限量之前(被筛掉的条目不占厂商名额)
  const quality = await filterByQuality(all);
  all = quality.kept;
  // filterByQuality 的 kept 是「已判定条目 + 新判定条目追加在末尾」, 丢失了时间降序;
  // 而下面的每厂商限量是按数组顺序取前 N 条, 不恢复排序的话新条目会被旧条目挤掉。
  // 2026-12-14 实测: 12-12 之后的 4 条新条目每轮都进了 all 却在限量后全部消失,
  // 页面最新内容停在 12-11, 且「新增 18 条、现有共 476 条」长期不变。
  all.sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  // 每厂商限量
  const count = {};
  all = all.filter((it) => {
    const comps = it.companies || [];
    // 按"条目主厂商"(第一个)计数限量; 无归属条目归入「其他」, 用独立配额
    const main = comps[0] || OTHER_ID;
    const cap = comps.length ? MAX_PER_COMPANY : MAX_PER_OTHER;
    count[main] = (count[main] || 0) + 1;
    return count[main] <= cap;
  });

  data.items = all;
  data.updatedAt = new Date().toISOString();
  saveData(data);
  saveJson(HEALTH_FILE, { updatedAt: data.updatedAt, sources: health });

  // 落盘增量状态, 供下次运行做条件请求与失败兜底
  try {
    fs.mkdirSync(path.dirname(FEED_STATE_FILE), { recursive: true });
    fs.writeFileSync(
      FEED_STATE_FILE,
      JSON.stringify({ __v: FEED_STATE_VERSION, feeds: feedState }),
      "utf8",
    );
    console.log(
      `抓取方式: 304 复用 ${feedStats.notModified} 源 / 重新解析 ${feedStats.fetched} 源 / 失败沿用上次 ${feedStats.fallback} 源`,
    );
  } catch (e) {
    console.log(`[WARN] 增量状态写入失败(不影响本次数据): ${e.message}`);
  }

  // 记下本轮判为低质的链接（30 天后清理，避免文件无限增长），下轮抓取直接跳过
  const nowMs = Date.now();
  for (const d of quality.dropped) {
    rejected[d.link] = { reason: d._dropReason, at: data.updatedAt };
  }
  for (const [link, v] of Object.entries(rejected)) {
    if (!v || !v.at || nowMs - new Date(v.at).getTime() > 30 * 86400e3) delete rejected[link];
  }
  saveJson(REJECTED_FILE, { updatedAt: data.updatedAt, links: rejected });
  fs.writeFileSync(HTML_FILE, renderHtml(data, health), "utf8");
  fs.writeFileSync(FEED_FILE, renderRss(data), "utf8");

  const failed = health.filter((h) => h.status !== "ok");
  console.log(`新增 ${added} 条, 现有共 ${all.length} 条; 来源 ${health.length - failed.length}/${health.length} 正常`);
  console.log(`已生成 ${HTML_FILE} 和 ${FEED_FILE}`);
}

main().catch((e) => {
  console.error("运行失败:", e);
  process.exit(1);
});
