// 📱 会员系统后台：手机通知（2026-11-29）
// 处理推送：收到通知就显示，点通知打开那一页 / 那一笔。不做离线快取（后台一定要连线才能用）
// 范围：/member-system/（每一页由 js/theme.js 注册；push.html 开通知时也会注册）
"use strict";

const ICON = "/member-system/img/push-icon.png";     // 下拉后看到的彩色大图
const BADGE = "/member-system/img/push-badge.png";   // 安卓状态栏小图：透明背景、白色图案（不能用方形 App 图标，会变白方块）

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

// 📱 App（2026-11-30）：不做快取，网页照常从网络读；只在没网络时显示一页「没有网络」，不会是空白
const OFFLINE_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>没有网络 · Mochii 会员系统</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif;text-align:center">
<div><div style="font-size:3rem">📶</div><h2>没有网络</h2><p style="color:#94a3b8">连上网络后按下面重新载入</p>
<button onclick="location.reload()" style="margin-top:8px;padding:10px 20px;border:0;border-radius:10px;background:#db2777;color:#fff;font-size:1rem">🔄 重新载入</button></div></body></html>`;
self.addEventListener("fetch", e => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() =>
    new Response(OFFLINE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } })));
});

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
