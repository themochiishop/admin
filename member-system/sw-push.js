// 📱 会员系统后台：手机通知（2026-11-29）
// 只处理推送：收到通知就显示，点通知打开那一页 / 那一笔。不做离线快取（后台一定要连线才能用）
// 范围：/member-system/（由 push.html 注册）
"use strict";

const ICON = "/member-system/img/push-icon.png";     // 下拉后看到的彩色大图
const BADGE = "/member-system/img/push-badge.png";   // 安卓状态栏小图：透明背景、白色图案（不能用方形 App 图标，会变白方块）

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: "Mochii Club", body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "Mochii Club", {
    body: d.body || "",
    icon: ICON,
    badge: BADGE,
    tag: d.tag || "ms",        // 同一笔的通知会盖掉旧的，不会一直堆
    renotify: true,            // 盖掉时也要响
    data: { url: d.url || "/member-system/index.html" },
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/member-system/index.html", self.location.origin);
  if (url.origin !== self.location.origin) return;   // 只开自己网站
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // 后台已经开着：切到那一页
    const w = wins.find(c => c.url.startsWith(self.location.origin + "/member-system/"));
    if (w) {
      try { const n = await w.navigate(url.href); if (n) return n.focus(); } catch (err) { /* 有些浏览器不能 navigate，就开新的 */ }
      try { await w.focus(); } catch (err) { /* ignore */ }
    }
    return self.clients.openWindow(url.href);
  })());
});
