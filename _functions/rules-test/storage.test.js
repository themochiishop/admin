// 🖼️ Firebase Storage 规则测试（商城奖品图片 rewards/）
// 在 _functions 资料夹执行：firebase emulators:exec --only storage,firestore --project demo-nm "cd rules-test && npm run test:storage"
"use strict";

const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { initializeTestEnvironment, assertFails, assertSucceeds } = require("@firebase/rules-unit-testing");
const { ref, uploadBytes, getBytes, deleteObject } = require("firebase/storage");
const { doc, setDoc } = require("firebase/firestore");

const OWNER = "mail@themochiishop.com";
const IMG = new Uint8Array(1000), WEBP = { contentType: "image/webp" };
let env;

test.before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-nm",
    firestore: { rules: fs.readFileSync(path.join(__dirname, "..", "firestore.rules"), "utf8") },
    storage: { rules: fs.readFileSync(path.join(__dirname, "..", "storage.rules"), "utf8") },
  });
  await env.withSecurityRulesDisabled(async c => {
    const db = c.firestore();
    await setDoc(doc(db, "staff/shop@x.test"), { perms: { member: { shop: true } } });
    await setDoc(doc(db, "staff/all@x.test"), { perms: { member: true } });
    await setDoc(doc(db, "staff/feed@x.test"), { perms: { member: { feed: true } } });
    await setDoc(doc(db, "staff/off@x.test"), { active: false, perms: { member: true } });
    await uploadBytes(ref(c.storage(), "rewards/seed.webp"), IMG, WEBP);
  });
});
test.after(async () => { if (env) await env.cleanup(); });

const st = (email, verified = true) => env.authenticatedContext("u_" + email, { email, email_verified: verified }).storage();
const up = (s, p, data = IMG, meta = WEBP) => uploadBytes(ref(s, p), data, meta);

test("店主可以上传", () => assertSucceeds(up(st(OWNER), "rewards/a.webp")));
test("staff 有 member.shop 可以上传", () => assertSucceeds(up(st("shop@x.test"), "rewards/b.webp")));
test("staff 有 member 全部权限可以上传（email 大小写不影响）", () => assertSucceeds(up(st("All@x.test"), "rewards/c.webp")));
test("staff 只有 member.feed 不能上传", () => assertFails(up(st("feed@x.test"), "rewards/d.webp")));
test("停用的 staff 不能上传", () => assertFails(up(st("off@x.test"), "rewards/e.webp")));
test("店主 email 未验证不能上传", () => assertFails(up(st(OWNER, false), "rewards/f.webp")));
test("一般会员不能上传", () => assertFails(up(st("member@gmail.test"), "rewards/g.webp")));
test("没登入不能上传", () => assertFails(up(env.unauthenticatedContext().storage(), "rewards/h.webp")));
test("不是图片不能上传", () => assertFails(up(st(OWNER), "rewards/x.html", IMG, { contentType: "text/html" })));
test("超过 3MB 不能上传", () => assertFails(up(st(OWNER), "rewards/big.webp", new Uint8Array(3 * 1024 * 1024 + 1))));
test("rewards/ 以外的位置不能上传", () => assertFails(up(st(OWNER), "other/a.webp")));
test("没登入也可以看图片", () => assertSucceeds(getBytes(ref(env.unauthenticatedContext().storage(), "rewards/seed.webp"))));
test("一般会员不能删除", () => assertFails(deleteObject(ref(st("member@gmail.test"), "rewards/seed.webp"))));
test("staff 有 member.shop 可以删除", () => assertSucceeds(deleteObject(ref(st("shop@x.test"), "rewards/seed.webp"))));
