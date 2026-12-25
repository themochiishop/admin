// 📊 积分来源统计的计算（points-stats.html 用；只算不写）
// 来源看积分记录的文件编号和原因（和 Cloud Functions、Firestore 规则、后台各页写入的一样）
export const SRC = {
  order:    { label: "🛒 购物（新订单）", buy: true },
  backfill: { label: "🔗 绑定时补旧订单", buy: true },
  checkin:  { label: "📅 每日签到" },
  checkinX: { label: "🏅 签到达人 / 分享" },
  welcome:  { label: "🎉 新会员礼、完善资料、关注" },
  birthday: { label: "🎂 生日积分" },
  gift:     { label: "🎁 店主赠送" },
  internal: { label: "🏷️ 内部会员开通礼" },
  other:    { label: "其他" },
};
const ms = v => v == null ? null : typeof v === "number" ? v : typeof v.toMillis === "function" ? v.toMillis() : +new Date(v);

// 不是订单的记录 → 来源；redeem = 兑换扣分 / 退回，out = 过期、店主扣分
export function kindOf(x) {
  const id = String(x.id || ""), why = String(x.reason || ""), d = Number(x.delta) || 0;
  if (x.redemptionId || /^兑换/.test(why)) return "redeem";
  if (/^expire_/.test(id) || why === "积分过期") return "expire";
  if (/^checkin_(m30|share)_/.test(id) || /^签到达人/.test(why)) return "checkinX";
  if (/^checkin_/.test(id) || /^每日签到/.test(why)) return "checkin";
  if (/^(welcome|profile|follow)_/.test(id) || /^(新会员欢迎礼|完善资料|关注我们)/.test(why)) return "welcome";
  if (/^birthday_/.test(id) || /^🎂/.test(why)) return "birthday";
  if (/内部会员开通礼/.test(why)) return "internal";
  if (d < 0) return "deduct";
  return /^奖励：/.test(why) ? "gift" : "other";
}

// ledger：[{ id, uid, delta, reason, orderNo, redemptionId, createdAt, availableAt }]
// redemptions：[{ id, uid, kind, status, cost, rewardId, rewardName, createdAt, test, gift }]
// opt：{ from, to（毫秒，to 不含）, skip: 不算的会员 Set }
export function pointStats(ledger, redemptions, { from = -Infinity, to = Infinity, skip = new Set() } = {}) {
  const inR = v => { const t = ms(v); return t == null ? from === -Infinity : t >= from && t < to; };
  // 同一位会员的同一张单：给分时已经过了可用时间 = 绑定时补的旧单；之后的更正、取消跟着同一类
  const old = new Set(), okey = x => x.uid + "|" + x.orderNo;
  ledger.forEach(x => {
    if (x.orderNo && x.delta > 0 && /^购物积分/.test(x.reason || "") && ms(x.availableAt) != null && ms(x.createdAt) >= ms(x.availableAt)) old.add(okey(x));
  });
  const src = Object.fromEntries(Object.keys(SRC).map(k => [k, { pts: 0, uids: new Set() }]));
  const by = new Map();
  const mem = uid => { if (!by.has(uid)) by.set(uid, { uid, buy: 0, free: 0, used: 0, coupons: 0, givenCoupons: 0 }); return by.get(uid); };
  let used = 0, expired = 0, deducted = 0;
  ledger.forEach(x => {
    if (!x.uid || skip.has(x.uid) || !inR(x.createdAt)) return;
    const d = Number(x.delta) || 0, m = mem(x.uid);
    const k = x.orderNo ? (old.has(okey(x)) ? "backfill" : "order") : kindOf(x);
    if (k === "redeem") { used -= d; m.used -= d; return; }
    if (k === "expire") { expired -= d; return; }
    if (k === "deduct") { deducted -= d; return; }
    src[k].pts += d; if (d > 0) src[k].uids.add(x.uid);
    if (SRC[k].buy) m.buy += d; else m.free += d;
  });
  const rw = new Map();
  redemptions.forEach(r => {
    if (!r.uid || skip.has(r.uid) || r.test === true || !inR(r.createdAt) || ["rejected", "cancelled"].includes(r.status)) return;
    const coupon = r.kind === "coupon", given = r.gift === true || !(Number(r.cost) > 0);
    const m = mem(r.uid);
    if (coupon) { if (given) m.givenCoupons++; else m.coupons++; }
    if (given) return;
    const key = r.rewardId || r.rewardName;
    if (!rw.has(key)) rw.set(key, { name: r.rewardName || "", coupon, n: 0, pts: 0, per: new Map() });
    const w = rw.get(key);
    w.n++; w.pts += Number(r.cost) || 0; w.per.set(r.uid, (w.per.get(r.uid) || 0) + 1);
  });
  const sources = Object.entries(src).map(([k, v]) => ({ key: k, label: SRC[k].label, buy: !!SRC[k].buy, pts: v.pts, members: v.uids.size }))
    .filter(x => x.pts || x.members).sort((a, b) => b.pts - a.pts);
  const buy = sources.filter(x => x.buy).reduce((s, x) => s + x.pts, 0), free = sources.filter(x => !x.buy).reduce((s, x) => s + x.pts, 0);
  return { sources, buy, free, total: buy + free, used, expired, deducted, net: buy + free - used - expired - deducted,
    members: [...by.values()],
    rewards: [...rw.values()].map(w => ({ name: w.name, coupon: w.coupon, n: w.n, pts: w.pts, members: w.per.size, max: Math.max(...w.per.values()) })).sort((a, b) => b.n - a.n) };
}
