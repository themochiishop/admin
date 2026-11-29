// 📱 后台手机通知测试（不用模拟器，不会真的发推送）：node --test test/push.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Timestamp } = require("firebase-admin/firestore");
const push = require("../src/push");

// 简单的记忆体资料库：collection().doc().get/set/create/update/delete、collection().get()
function memDb(seed = {}) {
  const data = new Map(Object.entries(seed));
  const docRef = (col, id) => ({
    id, path: col + "/" + id,
    async get() { const d = data.get(col + "/" + id); return { exists: d !== undefined, data: () => d, id }; },
    async set(v, o) { data.set(col + "/" + id, o && o.merge ? { ...(data.get(col + "/" + id) || {}), ...v } : { ...v }); },
    async create(v) { if (data.has(col + "/" + id)) throw new Error("ALREADY_EXISTS"); data.set(col + "/" + id, { ...v }); },
    async update(v) { if (!data.has(col + "/" + id)) throw new Error("NOT_FOUND"); data.set(col + "/" + id, { ...data.get(col + "/" + id), ...v }); },
    async delete() { data.delete(col + "/" + id); },
  });
  return {
    data,
    collection(col) {
      return {
        doc: id => docRef(col, id),
        async get() {
          const docs = [...data.keys()].filter(k => k.startsWith(col + "/")).map(k => {
            const id = k.slice(col.length + 1), r = docRef(col, id);
            return { id, ref: r, data: () => data.get(k) };
          });
          return { docs, size: docs.length };
        },
      };
    },
  };
}
const OWNER = { uid: "o", email: push.OWNER_EMAIL, emailVerified: true };
const OKID = "a".repeat(40);
const FCM ="https://fcm.googleapis.com/fcm/send/abc123";
const KEYS = { p256dh: "B".repeat(87), auth: "a".repeat(22) };
async function rejects(p, key) { await assert.rejects(p, e => { assert.equal(e.key, key, e.message); return true; }); }

test("只接受官方推送服务网址", () => {
  assert.ok(push.isPushEndpoint(FCM));
  assert.ok(push.isPushEndpoint("https://web.push.apple.com/QK0x"));
  assert.ok(push.isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x"));
  assert.ok(push.isPushEndpoint("https://wns2-sg2p.notify.windows.com/w/?token=x"));
  assert.ok(!push.isPushEndpoint("http://fcm.googleapis.com/x"));
  assert.ok(!push.isPushEndpoint("https://evil.com/fcm.googleapis.com"));
  assert.ok(!push.isPushEndpoint("https://fcm.googleapis.com.evil.com/x"));
  assert.ok(!push.isPushEndpoint("https://fcm.googleapis.com:8443/x"));
  assert.ok(!push.isPushEndpoint("not a url"));
});

test("不是店主不能用", async () => {
  const db = memDb();
  await rejects(push.ADMIN_OPS.key(db, null, {}), "push/login");
  await rejects(push.ADMIN_OPS.list(db, { uid: "x", email: "staff@example.com", emailVerified: true }, {}), "push/owner-only");
  await rejects(push.ADMIN_OPS.test(db, { ...OWNER, emailVerified: false }, {}), "push/owner-only");
});

test("VAPID 钥匙只建一次", async () => {
  const db = memDb();
  const a = await push.ADMIN_OPS.key(db, OWNER, {});
  const b = await push.ADMIN_OPS.key(db, OWNER, {});
  assert.equal(a.publicKey, b.publicKey);
  assert.ok(db.data.get("pushMeta/vapid").privateKey);
  assert.equal(a.privateKey, undefined);   // 私钥不会回传给网页
});

test("开通知：存订阅；坏网址 / 坏钥匙拒绝；列表不含钥匙；可以删除", async () => {
  const db = memDb();
  await rejects(push.ADMIN_OPS.subscribe(db, OWNER, { sub: { endpoint: "https://evil.com/x", keys: KEYS } }), "push/bad-endpoint");
  await rejects(push.ADMIN_OPS.subscribe(db, OWNER, { sub: { endpoint: FCM, keys: { p256dh: "x", auth: "y" } } }), "push/bad-keys");
  const { id } = await push.ADMIN_OPS.subscribe(db, OWNER, { sub: { endpoint: FCM, keys: KEYS }, label: "安卓 Chrome" });
  assert.equal(id, push.subIdOf(FCM));
  const { list } = await push.ADMIN_OPS.list(db, OWNER, {});
  assert.equal(list.length, 1); assert.equal(list[0].label, "安卓 Chrome"); assert.equal(list[0].active, true);
  assert.equal(list[0].keys, undefined); assert.equal(list[0].endpoint, undefined);
  // 同一部手机再开一次：还是同一笔
  await push.ADMIN_OPS.subscribe(db, OWNER, { sub: { endpoint: FCM, keys: KEYS }, label: "安卓 Chrome" });
  assert.equal((await push.ADMIN_OPS.list(db, OWNER, {})).list.length, 1);
  await push.ADMIN_OPS.unsubscribe(db, OWNER, { endpoint: FCM });
  assert.equal((await push.ADMIN_OPS.list(db, OWNER, {})).list.length, 0);
});

test("发送：成功记录时间；404/410 停用；其他错误只记录；失效 30 天清掉", async () => {
  const old = Timestamp.fromMillis(Date.now() - 31 * 864e5);
  const db = memDb({
    ["pushSubs/" + OKID]: { endpoint: FCM, keys: KEYS, active: true },
    "pushSubs/gone": { endpoint: FCM + "2", keys: KEYS, active: true },
    "pushSubs/err": { endpoint: FCM + "3", keys: KEYS, active: true },
    "pushSubs/old": { endpoint: FCM + "4", keys: KEYS, active: false, deadAt: old },
    "pushSubs/bad": { endpoint: "https://evil.com/x", keys: KEYS, active: true },
  });
  const calls = [];
  push._setSender(async (sub, payload, opts) => {
    calls.push({ sub, payload: JSON.parse(payload), opts });
    if (sub.endpoint === FCM + "2") throw Object.assign(new Error("gone"), { statusCode: 410 });
    if (sub.endpoint === FCM + "3") throw Object.assign(new Error("boom"), { statusCode: 500 });
  });
  const r = await push.sendAll(db, { title: "T", body: "B", url: "/member-system/redeem.html", tag: "x" });
  assert.deepEqual(r, { sent: 1, dead: 1, failed: 1, total: 3 });
  assert.equal(calls.length, 3);   // evil.com 不会被呼叫
  assert.equal(calls[0].payload.title, "T");
  assert.ok(calls[0].opts.vapidDetails.privateKey);
  assert.ok(db.data.get("pushSubs/" + OKID).lastOkAt);
  assert.equal(db.data.get("pushSubs/gone").active, false);
  assert.ok(db.data.get("pushSubs/gone").deadAt);
  assert.equal(db.data.get("pushSubs/err").active, true);
  assert.equal(db.data.get("pushSubs/err").fails, 1);
  assert.equal(db.data.has("pushSubs/old"), false);
  // 测试通知只发给指定那一部
  calls.length = 0;
  await push.ADMIN_OPS.test(db, OWNER, { id: OKID });
  assert.equal(calls.length, 1); assert.equal(calls[0].payload.tag, "test");
});

test("兑换：新的待审核才推；迎新礼、已审核、改别的栏位不推", async () => {
  const db = memDb({ "members/m1": { name: "小美" } });
  const m = await push.msgForRedemption(db, "r1", null, { uid: "m1", status: "pending", rewardName: "手链", variantName: "粉色", cost: 300 });
  assert.equal(m.title, "🛒 新兑换待审核");
  assert.equal(m.body, "小美 兑换「手链（粉色）」· 300 分");
  assert.equal(m.url, "/member-system/redeem.html?go=r1#pending");
  assert.equal(await push.msgForRedemption(db, "r1", null, { uid: "m1", status: "pending", newMember: true }), null);
  assert.equal(await push.msgForRedemption(db, "r1", { status: "pending" }, { status: "pending", note: "x" }), null);
  assert.equal(await push.msgForRedemption(db, "r1", { status: "pending" }, { status: "approved" }), null);
  assert.equal(await push.msgForRedemption(db, "r1", { status: "pending" }, null), null);
});

test("中奖、Feed、检举、新会员奖励、新会员", async () => {
  const db = memDb({ "members/m1": { name: "小美" } });
  const p = await push.msgForPrize(db, "w1", { status: "unclaimed" }, { status: "claimed", uid: "m1", prizeName: "公仔", delivery: "separate" });
  assert.equal(p.body, "小美 领取「公仔」 · 单独寄出"); assert.equal(p.url, "/member-system/prizes.html?go=w1#claimed");
  assert.equal(await push.msgForPrize(db, "w1", { status: "claimed" }, { status: "claimed" }), null);

  const f1 = await push.msgForFeedPost(db, "p1", null, { status: "pending", authorName: "阿花" });
  assert.equal(f1.body, "阿花 发了一篇新帖子"); assert.equal(f1.url, "/member-system/feed.html#post=p1");
  const f2 = await push.msgForFeedPost(db, "p1", { status: "published" }, { status: "pending", authorName: "阿花" });
  assert.equal(f2.body, "阿花 修改了帖子，要重新审核");
  assert.equal(await push.msgForFeedPost(db, "p1", null, { status: "published" }), null);

  const rp = await push.msgForReport(db, "t_u", { status: "open", kind: "comment", reason: "spam", targetKey: "t" });
  assert.equal(rp.body, "有会员检举了一则留言 · 广告 / 垃圾讯息"); assert.equal(rp.tag, "report:t");

  const nm = await push.msgForNewMemberReward(db, "n1", { status: "pending_order" }, { status: "order_review", uid: "m1" });
  assert.equal(nm.body, "小美 · 候选订单待审核");
  assert.equal(await push.msgForNewMemberReward(db, "n1", { status: "packed" }, { status: "shipped" }), null);
  assert.equal(await push.msgForNewMemberReward(db, "n1", { status: "order_review" }, { status: "order_review" }), null);

  const nmb = await push.msgForNewMember(db, "u9", { name: "Ali", email: "ali@example.com" });
  assert.equal(nmb.body, "Ali（ali@example.com）"); assert.equal(nmb.url, "/member-system/member.html?uid=u9");
});

test("签到达人礼物库存：跌到 20、10 各推一次；不是那个礼物 / 签到没开不推", async () => {
  const db = memDb({ "settings/perks": { checkin: { active: true, m30: { giftRewardId: "g1" } } } });
  const m = await push.msgForRewardStock(db, "g1", { stock: 21, name: "神秘礼物" }, { stock: 20, name: "神秘礼物" });
  assert.equal(m.body, "「神秘礼物」只剩 20 个，记得补货");
  assert.equal(await push.msgForRewardStock(db, "g1", { stock: 20 }, { stock: 19 }), null);
  assert.ok(await push.msgForRewardStock(db, "g1", { stock: 11 }, { stock: 10 }));
  assert.ok(await push.msgForRewardStock(db, "g1", { stock: 30 }, { stock: 5 }));   // 一次跌很多：推一次
  assert.equal(await push.msgForRewardStock(db, "g1", { stock: 10 }, { stock: 25 }), null);   // 补货不推
  assert.equal(await push.msgForRewardStock(db, "x", { stock: 21 }, { stock: 20 }), null);
  db.data.set("settings/perks", { checkin: { active: false, m30: { giftRewardId: "g1" } } });
  assert.equal(await push.msgForRewardStock(db, "g1", { stock: 21 }, { stock: 20 }), null);
});

test("得奖者已绑定：第一次只记下不推；之后新绑定的推一次；已加中奖 / 已按不用提醒 / 没绑定不推", async () => {
  const draw = {
    "homepage/drawIndex": [{ id: "d11", month: "2026-11" }, { id: "d10", month: "2026-10" }],
    "homepage/drawData/d11": { w1: "Prize | Winner | Order\n公仔 | amy88 | 2611AAA\n手链 | bob | 2611BBB\n杯子 | cat | 2611CCC" },
    "homepage/drawData/d10": { winners: "盲盒 | dan | 2610DDD\n贴纸 | eve | 26***EE" },
  };
  const getJson = async p => draw[p] ?? null;
  const db = memDb({
    "orders/2611AAA": { uid: "m1" },           // 绑定了、没加中奖 → 待发奖
    "orders/2611BBB": { uid: "m2" },           // 绑定了、已加进中奖
    "orders/2611CCC": {},                      // 还没绑定
    "orders/2610DDD": { uid: "m4" },           // 按过「不用提醒」
    "prizeWins/w1": { orderNo: "2611bbb " },
    "adminSettings/prizeReady": { dismissed: { "2610DDD": true } },
    [`pushSubs/${"b".repeat(40)}`]: { endpoint: FCM, keys: KEYS, active: true },
  });
  const calls = [];
  push._setSender(async (sub, payload) => { calls.push(JSON.parse(payload)); });

  const r1 = await push.checkReadyWinners(db, getJson);
  assert.equal(r1.init, true); assert.equal(r1.ready, 1);
  assert.equal(calls.length, 0);   // 第一次：只记下
  assert.ok(db.data.get("pushMeta/ready").pushed["2611AAA"]);

  // 第二次：没有新的
  await push.checkReadyWinners(db, getJson);
  assert.equal(calls.length, 0);

  // cat 绑定了 → 推一次
  db.data.set("orders/2611CCC", { uid: "m3" });
  const r3 = await push.checkReadyWinners(db, getJson);
  assert.equal(r3.ready, 1); assert.equal(calls.length, 1);
  assert.equal(calls[0].title, "🔗 得奖者已绑定，待发奖");
  assert.equal(calls[0].body, "cat · 2026-11 · 杯子（2611CCC）");
  assert.equal(calls[0].url, "/member-system/prizes.html");

  // 再跑：不重复推
  await push.checkReadyWinners(db, getJson);
  assert.equal(calls.length, 1);
});
