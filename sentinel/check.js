// 全站哨兵：每 30 分钟查一遍所有在线产品和家里电脑，出问题推到手机（ntfy，和极光提醒同一个主题），恢复了也推一句。
// 只发只读 GET；连试 2 次都失败才算挂了；只在“正常→挂了”“挂了→恢复”时推送，同一个问题不重复刷屏。
// 用法：node sentinel/check.js            普通检查
//       node sentinel/check.js weekly     周报（周日早上）
// 环境变量：NTFY_TOPIC（GitHub Secrets，不进仓库）；BREAK=<站点 id> 演练：把这个站点的网址故意改错，看推送通不通。
const fs = require("fs"), path = require("path");
const DIR = __dirname, CFG = JSON.parse(fs.readFileSync(path.join(DIR, "sites.json"), "utf8"));
const STATE_F = path.join(DIR, "state.json"); // 提交进仓库（状态变了才提交）：各站在不在线、最近 14 天的掉线记录
const STATS_F = path.join(DIR, "stats.json"); // 不提交，存在 Actions 缓存里：本周检查次数、在线次数、最长掉线
const TZ = "Australia/Melbourne", MODE = process.argv[2] || "check";
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 墨尔本时间 ----
function mel(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone: TZ, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d).map(x => [x.type, x.value]));
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  const h = +p.hour % 24, m = +p.minute;
  return { date: `${p.year}-${p.month}-${p.day}`, wd, h, m, mins: h * 60 + m, hm: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}` };
}
const ampm = hm => { const [h, m] = hm.split(":").map(Number); return `${h < 12 ? "上午" : h === 12 ? "中午" : "下午"} ${h > 12 ? h - 12 : h}:${String(m).padStart(2, "0")}`; };
const dur = min => min < 60 ? `${Math.max(1, Math.round(min))} 分钟` : min < 1440 ? `${(min / 60).toFixed(1).replace(/\.0$/, "")} 小时` : `${(min / 1440).toFixed(1).replace(/\.0$/, "")} 天`;

// ---- 单项检查 ----
async function once(s, url) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), (s.timeout || 20) * 1000);
  try {
    const r = await fetch(url, { headers: Object.assign({ "user-agent": "pbz-sentinel/1 (+github.com/pbz13p/aurora-alert)" }, s.headers || {}), redirect: "follow", signal: ctl.signal });
    const body = await r.text();
    if (!r.ok) return `返回 HTTP ${r.status}`;
    const e = s.expect || {};
    if (e.text && !body.includes(e.text)) return `页面里没有“${e.text}”`;
    if (e.jsonKey || e.jsonArray || e.jsonOk) {
      let j; try { j = JSON.parse(body); } catch { return "返回的不是 JSON"; }
      if (e.jsonArray && !Array.isArray(j)) return "返回的不是列表";
      if (e.jsonKey && (j == null || j[e.jsonKey] == null)) return `JSON 里没有 ${e.jsonKey}`;
    }
    return null;
  } catch (err) { return err.name === "AbortError" ? `${s.timeout || 20} 秒没响应` : `连不上（${(err.cause && err.cause.code) || err.message}）`; }
  finally { clearTimeout(t); }
}
async function check(s) {
  const url = process.env.BREAK === s.id ? s.url.replace(/^(https:\/\/[^/]+).*$/, "$1/__sentinel_drill_wrong_url__") : s.url;
  const e1 = await once(s, url); if (!e1) return null;
  await sleep(20000);
  const e2 = await once(s, url); return e2 ? e2 : null; // 第二次好了就算正常（偶发抖动不报）
}

// ---- 推送 ----
async function push(title, msg, { priority = "default", tags = "" } = {}) {
  console.log(`推送：${title}\n  ${msg.replace(/\n/g, "\n  ")}`);
  const topic = process.env.NTFY_TOPIC;
  if (!topic) { console.log("  （没有 NTFY_TOPIC，只打印不推送）"); return; }
  try {
    const r = await fetch(`https://ntfy.sh/${topic}`, { method: "POST", body: msg, headers: { Title: "=?UTF-8?B?" + Buffer.from(title).toString("base64") + "?=", Priority: priority, Tags: tags } });
    console.log("  ntfy 返回 HTTP", r.status);
  } catch (e) { console.log("  ntfy 推送失败：", e.message); }
}

// ---- 家里电脑掉线会影响的定时任务 ----
function tasksAhead(now, withinMin) {
  return CFG.homeTasks.filter(t => t.days.includes(now.wd) && (!t.dom || +now.date.slice(8) === t.dom)).map(t => { const [h, m] = t.time.split(":").map(Number); return Object.assign({}, t, { left: h * 60 + m - now.mins }); })
    .filter(t => t.left > 0 && t.left <= withinMin).sort((a, b) => a.left - b.left);
}
const affectLine = (now, within) => { const L = tasksAhead(now, within); return L.length ? "\n今天会跑不成：" + L.map(t => `${ampm(t.time)} 的 ${t.name}`).join("、") + "。" : ""; };

function weekKey(d = new Date()) { const m = mel(d), x = new Date(m.date + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() - x.getUTCDay()); return x.toISOString().slice(0, 10); } // 周日开始

async function main() {
  const S = fs.existsSync(STATE_F) ? JSON.parse(fs.readFileSync(STATE_F, "utf8")) : {};
  const T = fs.existsSync(STATS_F) ? JSON.parse(fs.readFileSync(STATS_F, "utf8")) : {};
  S.sites = S.sites || {}; S.warned = S.warned || {}; S.incidents = S.incidents || []; S.week = T.week || { start: weekKey(), stats: {} };
  const save = () => { const { week, lastRun, ...pub } = S; fs.writeFileSync(STATE_F, JSON.stringify(pub, null, 1) + "\n"); fs.writeFileSync(STATS_F, JSON.stringify({ week: S.week, lastRun: S.lastRun }, null, 1) + "\n"); };
  const now = mel(), nowIso = new Date().toISOString();

  if (MODE === "weekly") {
    const W = S.week, lines = CFG.sites.map(s => { const st = W.stats[s.id] || { n: 0, ok: 0, longest: 0 }; const pct = st.n ? (100 * st.ok / st.n) : 100;
      return `${pct >= 99.95 ? "✅" : pct >= 95 ? "🟡" : "❌"} ${s.name}：在线 ${pct.toFixed(pct >= 99.95 ? 0 : 1)}%${st.longest ? `，最长掉线 ${dur(st.longest)}` : ""}`; });
    await push("📊 本周网站在线周报", `${W.start} 起：\n` + lines.join("\n"), { tags: "bar_chart" });
    S.week = { start: weekKey(), stats: {} }; save(); return;
  }

  const res = await Promise.all(CFG.sites.map(async s => [s, await check(s)]));
  for (const [s, err] of res) {
    const prev = S.sites[s.id] || { up: true, since: nowIso };
    const st = S.week.stats[s.id] = S.week.stats[s.id] || { n: 0, ok: 0, longest: 0 };
    st.n++; if (!err) st.ok++;
    console.log(`${err ? "❌" : "✅"} ${s.name}${err ? "：" + err : ""}`);
    if (err && prev.up) { // 正常 → 挂了
      S.sites[s.id] = { up: false, since: nowIso, err };
      S.incidents.push({ id: s.id, name: s.name, start: nowIso, err });
      const pc = s.id === "earwise";
      await push(pc ? "⚠️ 家里电脑或慧听掉线了" : `❌ ${s.name} 挂了`,
        `${now.hm} 检查：${err}（连试 2 次）。\n修法：${s.fix}${pc ? affectLine(now, 12 * 60) : ""}`, { priority: "high", tags: "warning" });
    } else if (!err && !prev.up) { // 挂了 → 恢复
      const down = (Date.now() - Date.parse(prev.since)) / 60000;
      st.longest = Math.max(st.longest, Math.round(down));
      S.sites[s.id] = { up: true, since: nowIso };
      const inc = [...S.incidents].reverse().find(i => i.id === s.id && !i.end); if (inc) { inc.end = nowIso; inc.minutes = Math.round(down); }
      await push(`✅ ${s.name} 恢复了`, `掉线约 ${dur(down)}（${now.hm} 检查已正常）。`, { tags: "white_check_mark" });
    } else if (err) { // 还在挂：更新最长掉线，不重复推
      st.longest = Math.max(st.longest, Math.round((Date.now() - Date.parse(prev.since)) / 60000));
      S.sites[s.id] = Object.assign(prev, { err });
    } else S.sites[s.id] = prev;
  }
  // 家里电脑一直没恢复：定时任务开跑前 1 小时内再点名一次（每个任务每天只提醒一次）
  if (S.sites.earwise && !S.sites.earwise.up) {
    for (const t of tasksAhead(now, 60)) {
      const k = `${now.date} ${t.name}`; if (S.warned[k]) continue; S.warned[k] = 1;
      await push(`⏰ 家里电脑还没恢复，${ampm(t.time)} 的 ${t.name} 会跑不成`, `还有约 ${t.left} 分钟开跑。修法：看电脑是否睡眠、start_app 窗口是否开着。`, { priority: "high", tags: "alarm_clock" });
    }
  }
  for (const k of Object.keys(S.warned)) if (k.slice(0, 10) < now.date) delete S.warned[k];
  S.incidents = S.incidents.filter(i => Date.now() - Date.parse(i.start) < 14 * 864e5);
  S.lastRun = nowIso; save();
}
if (require.main === module) main().catch(e => { console.error("哨兵自己出错：", e); process.exit(1); });
module.exports = { mel, tasksAhead, dur, ampm, weekKey, once };
