// 白色 / 暗黑模式：在 <head> 最先执行，避免页面先闪一下白色
// 记在这台设备（localStorage）；没选过就跟着系统设定
(function () {
  var t = null;
  try { t = localStorage.getItem("msAdminTheme"); } catch (e) {}
  if (t !== "dark" && t !== "light") {
    t = window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  document.documentElement.setAttribute("data-theme", t);
})();

// 📱 Mochii 会员系统 App（2026-11-30）：每一页都接上 App 设定档，Chrome 才能「安装应用」
// 也在每一页启用 sw-push.js：从 App 点手机通知，会在 App 里打开那一笔
(function () {
  var head = document.head || document.getElementsByTagName("head")[0];
  if (!head || document.querySelector('link[rel="manifest"]')) return;
  function add(tag, attrs) {
    var el = document.createElement(tag);
    for (var k in attrs) el.setAttribute(k, attrs[k]);
    head.appendChild(el);
  }
  add("link", { rel: "manifest", href: "/member-system/manifest.webmanifest" });
  add("meta", { name: "theme-color", content: "#0f172a" });
  add("link", { rel: "apple-touch-icon", href: "/member-system/img/app-180.png" });
  add("meta", { name: "apple-mobile-web-app-capable", content: "yes" });
  add("meta", { name: "apple-mobile-web-app-title", content: "Mochii 会员系统" });
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("/member-system/sw-push.js", { scope: "/member-system/" })
        .catch(function (e) { console.warn("sw", e); });
    });
  }
})();
