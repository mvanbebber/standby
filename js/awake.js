// Keep the screen on the whole time No Sheet! is open (owner: the iPad must never lock during a gig).
// 1. The Wake Lock API, asked for again whenever iPadOS lets it go (it does after switching apps, and sometimes on its own).
// 2. A backup for iPads where Wake Lock isn't honored in home-screen apps: a tiny, silent, invisible looping video,
//    the standard way to keep iPad Safari awake. iPadOS only lets it start after a tap, so every tap checks it's running.
// Low Power Mode overrides all of this (it locks after 30 s whatever the settings): Settings explains that.
let lock = null, video = null;

async function request() {
  if (document.visibilityState !== 'visible') return;
  try {
    if ('wakeLock' in navigator && !lock) {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    }
  } catch { lock = null; }
  try {
    if (!video) {
      video = document.createElement('video');
      video.muted = true; video.loop = true; video.playsInline = true;
      video.setAttribute('muted', ''); video.setAttribute('playsinline', ''); video.setAttribute('aria-hidden', 'true');
      video.src = 'nosleep.mp4';
      video.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1';
      document.body.append(video);
    }
    if (video.paused) await video.play();
  } catch {}
}

export function keepAwake() {
  request();
  document.addEventListener('visibilitychange', request);
  for (const t of ['pointerdown', 'keydown']) document.addEventListener(t, () => { if (!lock || video?.paused) request(); }, { capture: true, passive: true });
  setInterval(request, 20000);
}
export const awakeState = () => ({ wakeLock: !!lock, video: !!video && !video.paused });
