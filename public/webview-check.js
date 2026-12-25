// Android draws this app with the phone's "Android System WebView" (Chrome on Android 7-9).
// One that was never updated leaves the screen black: say what to do instead. Plain old
// JavaScript on purpose, and only on phones.
(function () {
  if (!/Android/i.test(navigator.userAgent)) return;
  if (window.CSS && CSS.supports && CSS.supports("color", "color-mix(in srgb, red, blue)")) return;
  var texts = {
    tr: ["Küçük bir güncelleme gerekiyor", "Telefonunun görüntüleme bileşeni eski olduğu için uygulama açılamıyor. Play Store'da aşağıdaki iki uygulamayı güncelle, sonra CYBERGAH EDİTÖR'ü kapatıp yeniden aç.", "güncelle"],
    ku: ["Nûvekirineke biçûk pêwîst e", "Ji ber ku pêkhateya nîşandanê ya telefona te kevn e, sepan venabe. Di Play Store de her du sepanên jêrîn nû bike, paşê CYBERGAH EDİTÖR bigire û dîsa veke.", "nû bike"],
    en: ["A small update is needed", "The app cannot open because a display component of your phone is out of date. Update the two apps below in the Play Store, then close CYBERGAH EDİTÖR and open it again.", "update"],
  };
  var lang = (navigator.language || "en").slice(0, 2).toLowerCase();
  var t = texts[lang] || (lang === "km" ? texts.ku : texts.en);
  function add(parent, tag, text, css) {
    var e = document.createElement(tag);
    e.textContent = text;
    e.style.cssText = css;
    parent.appendChild(e);
    return e;
  }
  function show() {
    var box = add(document.body, "div", "", "position:fixed;top:0;left:0;right:0;bottom:0;z-index:99999;overflow:auto;background:#111113;color:#fff;font:17px/1.5 sans-serif;padding:72px 28px 28px");
    add(box, "h1", t[0], "font-size:26px;line-height:1.25;margin:0 0 14px");
    add(box, "p", t[1], "margin:0 0 28px;color:#d3d3da");
    [["Android System WebView", "com.google.android.webview"], ["Google Chrome", "com.android.chrome"]].forEach(function (app) {
      var b = add(box, "button", app[0] + ": " + t[2], "display:block;width:100%;margin:0 0 14px;padding:16px;border:0;border-radius:14px;background:#e01f31;color:#fff;font:bold 17px sans-serif");
      b.onclick = function () {
        if (window.KurguHost) window.KurguHost.openUrl("https://play.google.com/store/apps/details?id=" + app[1]);
      };
    });
  }
  if (document.body) show();
  else document.addEventListener("DOMContentLoaded", show);
})();
