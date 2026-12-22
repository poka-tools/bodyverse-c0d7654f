/* BODYVERSE Service Worker — full offline support.
   Precaches the app shell + all bundled libraries (three.js / chart.js / jszip)
   so the home-screen app works with no network (e.g. inside a gym).
   Bump CACHE_VERSION whenever any precached asset changes to force an update. */
const CACHE_VERSION = 'bodyverse-v286';

// 画面に出す「今回の変更点」。リリースごとにここを書き換える（新SW＝新コードが正）。
// 更新バナーは新しいSWにこの内容を問い合わせて表示する。
const APP_VERSION = 'v286';
const RELEASE_NOTES = [
  'データ管理に「メニューを自動作成」を追加しました。過去のセッション記録から次回メニューを作り、メニュー未設定の予約にまとめて登録します（端末内で完結・外部送信なし）。自分のAI（ChatGPT・Claudeなど）にコピペで作らせる連携も使えます。',
  '登録したあとでも「直近の自動作成を取り消す」で元に戻せます（自分で編集したものは触りません）。'
];

const PRECACHE = [
  './index.html',
  './m.html',
  './analysis/analysis-core.js',
  './backup/backup-core.js',
  './menu-proposal/menu-proposal-core.js',
  './menu-proposal/menu-generator-core.js',
  './menu-proposal/menu-ai-bridge-core.js',
  './index-3d.html',
  './manifest.webmanifest',
  './logo-data.js',
  './bodyverse-logo.png',
  './icons/apple-touch-icon.png',
  './icons/apple-touch-icon-tk.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-192-maskable.png',
  './icons/icon-512-maskable.png',
  './icons/favicon-16.png',
  './icons/favicon-32.png',
  './icons/favicon-192.png',
  './icons/favicon-512.png',
  './icons/trekaru.png',
  './icons/og-cover.jpg',
  './vendor/chartjs/chart.umd.min.js',
  './vendor/jszip/jszip.min.js',
  './vendor/qrcode/qrcode.js',
  './vendor/jspdf/jspdf.umd.min.js',
  './vendor/html2canvas/html2canvas.min.js',
  './vendor/three/three.module.js',
  './vendor/three/addons/controls/OrbitControls.js',
  './vendor/three/addons/postprocessing/EffectComposer.js',
  './vendor/three/addons/postprocessing/RenderPass.js',
  './vendor/three/addons/postprocessing/UnrealBloomPass.js',
  './vendor/three/addons/postprocessing/OutputPass.js',
  './vendor/three/addons/postprocessing/Pass.js',
  './vendor/three/addons/postprocessing/ShaderPass.js',
  './vendor/three/addons/postprocessing/MaskPass.js',
  './vendor/three/addons/shaders/CopyShader.js',
  './vendor/three/addons/shaders/LuminosityHighPassShader.js',
  './vendor/three/addons/shaders/OutputShader.js'
];

// Absolute URL of the app shell, used as the offline navigation fallback.
// The mobile trainer app (m.html) is the primary/sales app, so it is the shell.
const SHELL_URL = new URL('./m.html', self.registration.scope).href;

self.addEventListener('install', (event) => {
  // ここでは skipWaiting しない＝新SWは「待機」状態で留まり、
  // ユーザーが更新バナーの「更新する」を押したときだけ切り替える。
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(PRECACHE))
  );
});

// ページからのメッセージ：更新実行 / 変更点の問い合わせ。
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'GET_VERSION_INFO') {
    const port = event.ports && event.ports[0];
    if (port) port.postMessage({ version: APP_VERSION, notes: RELEASE_NOTES });
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Only handle our own origin; let everything else hit the network normally.
  if (url.origin !== self.location.origin) return;

  // Navigations: serve cached shell when offline so the app always opens.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match(SHELL_URL).then((r) => r || caches.match('./m.html')))
    );
    return;
  }

  // Cache-first for everything we precached; network fallback otherwise.
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req))
  );
});
