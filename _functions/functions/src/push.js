// 📱 后台手机通知（2026-11-29，参照 MSMS 第 143 次）
// 只推给店主：会员系统有事要处理时，店主的手机马上响，点通知直接打开那一页 / 那一笔
//
// 资料（都只有后端读写，Firestore 规则没开放 = 网页读不到）：
//   pushMeta/vapid   VAPID 钥匙（第一次开通知时自动建立，只建一次；换掉的话所有手机都要重新开通知）
//   pushSubs/{id}    每部手机一笔：endpoint、keys、label、active、createdAt、lastOkAt、deadAt、lastErr
//
// 网页（push.html）只能透过 pushAdmin 呼叫：key / subscribe / unsubscribe / list / test
// 触发器（index.js）在事件发生时呼叫 msgFor*() 算出通知内容，再 sendAll()
"use strict";

const crypto = require("crypto");
const { Timestamp } = require("firebase-admin/firestore");
const webpush = require("web-push");

const { OWNER_EMAIL } = require("./core");   // 店主邮箱：和其他功能用同一个
const VAPID_SUBJECT = "mailto:" + OWNER_EMAIL;
const DAY = 24 * 60 * 60 * 1000;
const DEAD_KEEP_MS = 30 * DAY;   // 失效的手机 30 天后清掉
const BASE = "/member-system/";

class PushError extends Error {
  constructor(key, message, code = "failed-precondition") { super(message); this.key = key; this.code = code; }
}
const fail = (key, msg, code) => { throw new PushError(key, msg, code); };

// 测试时可以换掉真正的发送（不会真的连到推送服务）
let sender = (sub, payload, opts) => webpush.sendNotification(sub, payload, opts);
function _setSender(fn) { sender = fn; }

const now = () => Timestamp.now();

// ---------- 权限：只有店主 ----------
function requireOwner(ctx) {
  if (!ctx) fail("push/login", "请先登入", "unauthenticated");
  if (!(ctx.emailVerified && String(ctx.email || "").toLowerCase() === OWNER_EMAIL))
    fail("push/owner-only", "只有店主可以使用手机通知", "permission-denied");
}

// ---------- 只接受官方推送服务的网址（防止被拿去打别的网站） ----------
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,                 // Chrome / Android / Edge(新)
  /^android\.googleapis\.com$/,
  /^(.+\.)?push\.apple\.com$/,              // iPhone / Mac Safari
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^(.+\.)?notify\.windows\.com$/,          // Windows
];
function isPushEndpoint(url) {
  let u;
  try { u = new URL(String(url || "")); } catch (e) { return false; }
  return u.protocol === "https:" && !u.port && PUSH_HOSTS.some(re => re.test(u.hostname));
}
const subIdOf = endpoint => crypto.createHash("sha256").update(String(endpoint)).digest("hex").slice(0, 40);
const b64ok = (s, min, max) => typeof s === "string" && /^[A-Za-z0-9_-]+=*$/.test(s) && s.length >= min && s.length <= max;

// ---------- VAPID 钥匙：没有就建一次 ----------
async function getVapid(db) {
  const ref = db.collection("pushMeta").doc("vapid");
  const snap = await ref.get();
  if (snap.exists && snap.data().publicKey && snap.data().privateKey) return snap.data();
  const keys = webpush.generateVAPIDKeys();
  try {
    await ref.create({ publicKey: keys.publicKey, privateKey: keys.privateKey, createdAt: now() });
    return keys;
  } catch (e) {
    // 同时有两个人建：用先建好的那一组
    const again = await ref.get();
    if (again.exists && again.data().publicKey) return again.data();
    throw e;
  }
}

// ---------- 发送 ----------
// msg = { title, body, url, tag }；回传 { sent, dead, failed, total }
async function sendAll(db, msg, { only = null } = {}) {
  const vapid = await getVapid(db);
  const snap = await db.collection("pushSubs").get();
  const t = now(), out = { sent: 0, dead: 0, failed: 0, total: 0 };
  const payload = JSON.stringify({
    title: String(msg.title || "Mochii Club").slice(0, 80),
    body: String(msg.body || "").slice(0, 200),
    url: String(msg.url || BASE + "index.html").slice(0, 300),
    tag: String(msg.tag || "ms").slice(0, 80),
  });
  const jobs = [];
  for (const d of snap.docs) {
    const s = d.data();
    if (s.active !== true) {
      // 失效超过 30 天 → 清掉
      const dead = s.deadAt && s.deadAt.toMillis ? s.deadAt.toMillis() : 0;
      if (dead && t.toMillis() - dead > DEAD_KEEP_MS) jobs.push(d.ref.delete().catch(() => {}));
      continue;
    }
    if (only && d.id !== only) continue;
    if (!isPushEndpoint(s.endpoint)) continue;
    out.total++;
    jobs.push((async () => {
      try {
        await sender({ endpoint: s.endpoint, keys: s.keys }, payload, {
          TTL: 24 * 60 * 60, urgency: "high",
          vapidDetails: { subject: VAPID_SUBJECT, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
        });
        out.sent++;
        await d.ref.update({ lastOkAt: t, lastErr: null, fails: 0 });
      } catch (e) {
        const code = e && e.statusCode;
        if (code === 404 || code === 410) {
          // 这部手机的订阅已经失效（取消了通知、清了浏览器资料……）→ 停用
          out.dead++;
          await d.ref.update({ active: false, deadAt: t, lastErr: "失效（" + code + "）" }).catch(() => {});
        } else {
          out.failed++;
          await d.ref.update({ lastErr: String((e && (e.body || e.message)) || e).slice(0, 200), fails: (Number(s.fails) || 0) + 1 }).catch(() => {});
        }
      }
    })());
  }
  await Promise.all(jobs);
  return out;
}

// ---------- 后台网页呼叫（pushAdmin） ----------
async function opKey(db, ctx) {
  requireOwner(ctx);
  const v = await getVapid(db);
  return { publicKey: v.publicKey };
}
async function opSubscribe(db, ctx, data) {
  requireOwner(ctx);
  const sub = data && data.sub;
  if (!sub || !isPushEndpoint(sub.endpoint)) fail("push/bad-endpoint", "这个浏览器的推送网址不支援", "invalid-argument");
  if (String(sub.endpoint).length > 1000) fail("push/bad-endpoint", "推送网址太长", "invalid-argument");
  const keys = sub.keys || {};
  if (!b64ok(keys.p256dh, 80, 100) || !b64ok(keys.auth, 16, 30)) fail("push/bad-keys", "推送资料不完整", "invalid-argument");
  const id = subIdOf(sub.endpoint);
  const ref = db.collection("pushSubs").doc(id);
  const old = await ref.get();
  await ref.set({
    endpoint: String(sub.endpoint), keys: { p256dh: keys.p256dh, auth: keys.auth },
    label: String((data && data.label) || "手机").slice(0, 60),
    active: true, deadAt: null, lastErr: null, fails: 0,
    createdAt: old.exists && old.data().createdAt ? old.data().createdAt : now(),
    updatedAt: now(),
  }, { merge: true });
  return { id };
}
async function opUnsubscribe(db, ctx, data) {
  requireOwner(ctx);
  const id = data && (data.id || (data.endpoint && subIdOf(data.endpoint)));
  if (!id || !/^[0-9a-f]{40}$/.test(id)) fail("push/bad-id", "找不到这部手机", "invalid-argument");
  await db.collection("pushSubs").doc(id).delete();
  return { ok: true };
}
async function opList(db, ctx) {
  requireOwner(ctx);
  const snap = await db.collection("pushSubs").get();
  const ms = v => (v && v.toMillis ? v.toMillis() : null);
  return {
    list: snap.docs.map(d => {
      const s = d.data();
      return { id: d.id, label: s.label || "", active: s.active === true, createdAt: ms(s.createdAt),
        lastOkAt: ms(s.lastOkAt), deadAt: ms(s.deadAt), lastErr: s.lastErr || "" };
    }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
  };
}
async function opTest(db, ctx, data) {
  requireOwner(ctx);
  const only = data && data.id && /^[0-9a-f]{40}$/.test(data.id) ? data.id : null;
  const r = await sendAll(db, {
    title: "🔔 测试通知", body: "手机通知正常 ✅ 有事要处理时会这样提醒你",
    url: BASE + "push.html", tag: "test",
  }, { only });
  return r;
}

// ---------- 事件 → 通知内容（回传 null = 不用推） ----------
const st = d => (d ? d.status : undefined);
const NM_LABEL = { pending_approval: "待批准", order_review: "候选订单待审核", expired_review: "已逾期，待处理" };
const REPORT_REASON = { spam: "广告 / 垃圾讯息", abuse: "不友善 / 骚扰", inappropriate: "不当内容", other: "其他" };
const enc = encodeURIComponent;

async function memberName(db, uid) {
  if (!uid) return "会员";
  try {
    const s = await db.collection("members").doc(String(uid)).get();
    return (s.exists && s.data().name) || "会员";
  } catch (e) { return "会员"; }
}

// 🛒 新兑换待审核（迎新礼由「新会员奖励」那一项推）
async function msgForRedemption(db, id, before, after) {
  if (!after || st(after) !== "pending" || st(before) === "pending" || after.newMember === true) return null;
  const name = await memberName(db, after.uid);
  const what = (after.rewardName || "奖品") + (after.variantName ? "（" + after.variantName + "）" : "");
  return { title: "🛒 新兑换待审核", body: `${name} 兑换「${what}」· ${Number(after.cost) || 0} 分`,
    url: `${BASE}redeem.html?go=${enc(id)}#pending`, tag: "redeem:" + id };
}
// 🏆 中奖奖品已领取
async function msgForPrize(db, id, before, after) {
  if (!after || st(after) !== "claimed" || st(before) === "claimed") return null;
  const name = after.winnerName || await memberName(db, after.uid);
  return { title: "🏆 中奖奖品已领取", body: `${name} 领取「${after.prizeName || "奖品"}」${after.delivery === "separate" ? " · 单独寄出" : ""}`,
    url: `${BASE}prizes.html?go=${enc(id)}#claimed`, tag: "prize:" + id };
}
// ✨ Feed 帖子待审核（新帖，或已发布的帖子改过要重新审核）
async function msgForFeedPost(db, id, before, after) {
  if (!after || st(after) !== "pending" || st(before) === "pending") return null;
  const who = after.authorName || "会员";
  return { title: "✨ Feed 帖子待审核", body: before ? `${who} 修改了帖子，要重新审核` : `${who} 发了一篇新帖子`,
    url: `${BASE}feed.html#post=${enc(id)}`, tag: "feed:" + id };
}
// 🚩 新检举
async function msgForReport(db, id, after) {
  if (!after || st(after) !== "open") return null;
  const kind = after.kind === "comment" ? "留言" : "帖子";
  return { title: "🚩 新检举", body: `有会员检举了一则${kind} · ${REPORT_REASON[after.reason] || after.reason || "其他"}`,
    url: `${BASE}feed.html#reports`, tag: "report:" + (after.targetKey || id) };
}
// 🎁 新会员奖励待处理（打包 / 寄出的状态由打包清单处理，不推）
async function msgForNewMemberReward(db, id, before, after) {
  const s = st(after);
  if (!after || !NM_LABEL[s] || st(before) === s) return null;
  const name = await memberName(db, after.uid);
  return { title: "🎁 新会员奖励待处理", body: `${name} · ${NM_LABEL[s]}`,
    url: `${BASE}newmember.html#review`, tag: "nm:" + id };
}
// 🆕 新会员注册
async function msgForNewMember(db, uid, after) {
  if (!after) return null;
  const name = after.name || "（没有名字）";
  return { title: "🆕 新会员注册", body: after.email ? `${name}（${after.email}）` : name,
    url: `${BASE}member.html?uid=${enc(uid)}`, tag: "member:" + uid };
}
// 📦 签到达人礼物库存剩 20 / 10（库存从上面跌到这一级时推一次）
const STOCK_LEVELS = [10, 20];
async function msgForRewardStock(db, id, before, after) {
  if (!before || !after) return null;
  const a = after.stock, b = before.stock;
  if (typeof a !== "number" || typeof b !== "number" || a >= b) return null;
  const level = STOCK_LEVELS.find(L => b > L && a <= L);
  if (level === undefined) return null;
  // 跌过门槛才读设定：是不是签到达人礼物、签到有没有开
  const p = await db.collection("settings").doc("perks").get();
  const c = (p.exists ? p.data().checkin : null) || {};
  if (c.active !== true || !c.m30 || c.m30.giftRewardId !== id) return null;
  return { title: "📦 签到达人礼物库存不足", body: `「${after.name || "礼物"}」只剩 ${a} 个，记得补货`,
    url: `${BASE}perks.html`, tag: "cistock:" + id };
}

const ADMIN_OPS = { key: opKey, subscribe: opSubscribe, unsubscribe: opUnsubscribe, list: opList, test: opTest };

module.exports = {
  PushError, ADMIN_OPS, OWNER_EMAIL, sendAll, getVapid, isPushEndpoint, subIdOf, _setSender,
  msgForRedemption, msgForPrize, msgForFeedPost, msgForReport, msgForNewMemberReward, msgForNewMember, msgForRewardStock,
};
