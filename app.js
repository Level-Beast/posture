const $ = id => document.getElementById(id);
const cv = $('view'), g = cv.getContext('2d'), video = document.createElement('video');
video.playsInline = video.muted = true;
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

let model, loading, stream, facing = 'environment', audio, lock;
let pts = null, now = null, base = null, samples = null;
let measuring = false, frozen = false, taps = [];
let still = document.createElement('canvas');
let lastDetect = 0, lastTick = 0, badFor = 0, lastAlert = 0, sinceMove = 0;
let session = { good: 0, total: 0, alerts: 0, line: [] };
const say = t => $('status').textContent = t;

async function loadModel() {
  try {
    const { PoseLandmarker, FilesetResolver } = await import(CDN + '/vision_bundle.mjs');
    const files = await FilesetResolver.forVisionTasks(CDN + '/wasm');
    model = await PoseLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: MODEL }, runningMode: 'VIDEO', numPoses: 1
    });
    say('Ready. Sit well, then press Calibrate.');
  } catch (e) {
    loading = null;
    say('Pose model failed to load. Check internet, then press Start again. Angle tool still works.');
  }
}

async function startCamera() {
  try {
    stream?.getTracks().forEach(t => t.stop());
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 960 } } });
    video.srcObject = stream;
    await video.play();
    base = samples = pts = now = null;
    taps = [];
    setFrozen(false);
    say(model ? 'Ready. Sit well, then press Calibrate.' : 'Loading pose model…');
    if (!model) loading ||= loadModel();
    keepAwake();
  } catch (e) {
    say('Camera blocked or unavailable. Open over HTTPS and allow camera access.');
  }
}

async function keepAwake() {
  try { lock = await navigator.wakeLock?.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && stream) keepAwake();
});

// Degrees between the upward vertical and the line from a to b, positive toward the face
const lean = (a, b, dir) => Math.atan2((b.x - a.x) * dir, a.y - b.y) * 180 / Math.PI;
function joint(a, b, c) {
  let d = Math.abs(Math.atan2(a.y - b.y, a.x - b.x) - Math.atan2(c.y - b.y, c.x - b.x)) * 180 / Math.PI;
  return d > 180 ? 360 - d : d;
}

function analyse(lm) {
  // use whichever side of the body the camera sees better
  const side = lm[7].visibility >= lm[8].visibility ? 0 : 1;
  const get = i => ({ x: lm[i].x * cv.width, y: lm[i].y * cv.height, v: lm[i].visibility });
  const ear = get(7 + side), sh = get(11 + side), elb = get(13 + side), wr = get(15 + side), hip = get(23 + side), nose = get(0);
  if (ear.v < .5 || sh.v < .5) return null;
  const dir = Math.sign(nose.x - ear.x) || 1;
  return {
    ear, sh, elb, wr, hip,
    neck: lean(sh, ear, dir),
    torso: hip.v > .5 ? lean(hip, sh, dir) : null,
    elbow: elb.v > .5 && wr.v > .5 ? joint(sh, elb, wr) : null,
    x: sh.x / cv.width, y: sh.y / cv.height
  };
}

function problems(p) {
  const out = [];
  if (p.neck - base.neck > 8) out.push('head forward');
  if (p.torso !== null && base.torso !== null) {
    if (p.torso - base.torso > 10) out.push('leaning forward');
    if (base.torso - p.torso > 10) out.push('leaning back');
  }
  if (Math.hypot(p.x - base.x, p.y - base.y) > .08) out.push('position shifted');
  return out;
}

function alertUser(text) {
  say(text);
  $('flash').classList.add('on');
  setTimeout(() => $('flash').classList.remove('on'), 500);
  navigator.vibrate?.(200);
  if (!$('sound').checked || !audio) return;
  const o = audio.createOscillator(), v = audio.createGain();
  o.frequency.value = 660; v.gain.value = .2;
  o.connect(v).connect(audio.destination);
  o.start(); o.stop(audio.currentTime + .3);
}

function tick(dt) {
  for (const k of ['neck', 'torso', 'elbow'])
    $(k).textContent = now?.[k] != null ? Math.round(now[k]) + '°' : '–';

  if (samples) {
    if (now) samples.list.push(now);
    if (performance.now() < samples.end) return say('Hold still…');
    const list = samples.list;
    samples = null;
    if (list.length < 5) return say('Could not see ear and shoulder. Adjust the phone and retry.');
    const avg = k => {
      const a = list.map(p => p[k]).filter(n => n !== null);
      return a.length ? a.reduce((s, n) => s + n, 0) / a.length : null;
    };
    base = { neck: avg('neck'), torso: avg('torso'), x: avg('x'), y: avg('y') };
    session = { good: 0, total: 0, alerts: 0, line: [] };
    badFor = sinceMove = 0;
    return say('Calibrated. Monitoring.');
  }
  if (!base) return;
  if (!now) { badFor = 0; sinceMove = 0; return say('Cannot see you. Paused.'); }

  const bad = problems(now);
  session.total += dt;
  sinceMove += dt;
  if (!bad.length) { session.good += dt; badFor = 0; }
  else badFor += dt;
  while (session.line.length < Math.floor(session.total)) session.line.push(bad.length ? 0 : 1);
  say(bad.length ? 'Check: ' + bad.join(', ') : 'Looking good');

  const t = performance.now();
  if (badFor >= +$('delay').value && t - lastAlert > 20000) {
    lastAlert = t; session.alerts++;
    alertUser('Fix: ' + bad.join(', '));
  }
  const limit = +$('move').value * 60;
  if (limit && sinceMove >= limit) { sinceMove = 0; alertUser('Time to stand up and move.'); }
  drawStats();
}

function drawStats() {
  const pct = session.total ? Math.round(100 * session.good / session.total) : 0;
  $('stats').textContent = `${Math.floor(session.total / 60)} min ${Math.floor(session.total % 60)} s watched, ${pct}% good, ${session.alerts} alerts`;
  const c = $('strip').getContext('2d'), n = session.line.length;
  c.clearRect(0, 0, 600, 28);
  session.line.forEach((ok, i) => {
    c.fillStyle = ok ? '#6fe0a8' : '#ff6b57';
    c.fillRect(i * 600 / n, 0, 600 / n + 1, 28);
  });
}

function path(points, color) {
  g.strokeStyle = g.fillStyle = color;
  g.lineWidth = cv.width / 120;
  g.beginPath();
  points.forEach((p, i) => i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y));
  g.stroke();
  for (const p of points) { g.beginPath(); g.arc(p.x, p.y, cv.width / 70, 0, 7); g.fill(); }
}

function frame(t) {
  requestAnimationFrame(frame);
  const live = stream && video.readyState >= 2;
  if (frozen) g.drawImage(still, 0, 0);
  else if (live) {
    if (cv.width !== video.videoWidth || cv.height !== video.videoHeight) {
      cv.width = video.videoWidth; cv.height = video.videoHeight;
      base = null; taps = [];
    }
    g.drawImage(video, 0, 0);
  } else return;

  if (live && !frozen && !measuring && model && t - lastDetect > 200) {
    lastDetect = t;
    const lm = model.detectForVideo(video, t).landmarks[0];
    now = lm ? analyse(lm) : null;
    pts = now;
    const dt = Math.min((t - lastTick) / 1000, 1);
    lastTick = t;
    tick(dt);
  }

  if (measuring) {
    if (taps.length) path(taps, '#ffd447');
    if (taps.length === 3) {
      const a = Math.round(joint(...taps));
      g.font = `bold ${cv.width / 14}px system-ui`;
      g.fillStyle = '#ffd447';
      g.fillText(a + '°', taps[1].x + 12, taps[1].y - 12);
    }
  } else if (pts) {
    const color = base && problems(pts).length ? '#ff6b57' : '#6fe0a8';
    path([pts.ear, pts.sh, ...(pts.torso !== null ? [pts.hip] : [])], color);
    if (pts.elbow !== null) path([pts.sh, pts.elb, pts.wr], color);
    // plumb line through the shoulder
    g.setLineDash([8, 8]);
    g.strokeStyle = '#ffd447';
    g.beginPath(); g.moveTo(pts.sh.x, pts.sh.y); g.lineTo(pts.sh.x, 0); g.stroke();
    g.setLineDash([]);
  }
}

function setFrozen(on) {
  frozen = on && !!stream;
  if (frozen) {
    still.width = video.videoWidth; still.height = video.videoHeight;
    still.getContext('2d').drawImage(video, 0, 0);
  }
  $('freeze').setAttribute('aria-pressed', frozen);
}

function ready() {
  audio ||= new AudioContext();
  audio.resume();
}
$('start').onclick = () => {
  ready();
  // iOS needs a tap before it shares motion data
  window.DeviceMotionEvent?.requestPermission?.().catch(() => {});
  startCamera();
};
$('flip').onclick = () => { facing = facing === 'user' ? 'environment' : 'user'; startCamera(); };
$('calib').onclick = () => {
  if (!model || !stream) return say('Start the camera and wait for the model first.');
  ready();
  measuring = false; setFrozen(false);
  $('angle').setAttribute('aria-pressed', false);
  samples = { end: performance.now() + 3000, list: [] };
};
$('angle').onclick = () => {
  measuring = !measuring; taps = [];
  $('angle').setAttribute('aria-pressed', measuring);
  say(measuring ? 'Tap three points. The angle is at the second. Posture tracking is paused.' : 'Posture mode');
};
$('freeze').onclick = () => setFrozen(!frozen);
cv.onclick = e => {
  if (!measuring) return;
  const r = cv.getBoundingClientRect();
  if (taps.length === 3) taps = [];
  taps.push({ x: (e.clientX - r.left) * cv.width / r.width, y: (e.clientY - r.top) * cv.height / r.height });
};

addEventListener('devicemotion', e => {
  const a = e.accelerationIncludingGravity;
  if (a?.x == null) return;
  const d = Math.atan2(Math.abs(a.x), Math.abs(a.y)) * 180 / Math.PI;
  const off = Math.round(Math.min(d, 90 - d));
  $('level').textContent = `Phone tilt: ${off}° off level${off > 3 ? ', straighten it for accurate angles' : ''}`;
});

const load = () => { try { return JSON.parse(localStorage.getItem('sessions')) || []; } catch { return []; } };
$('save').onclick = () => {
  if (!session.total) return say('Nothing to save yet.');
  try {
    localStorage.setItem('sessions', JSON.stringify([...load(), {
      date: new Date().toISOString(), seconds: Math.round(session.total),
      goodPercent: Math.round(100 * session.good / session.total), alerts: session.alerts
    }]));
    say('Session saved.');
  } catch { say('Could not save. Browser storage is full or blocked.'); }
};
$('export').onclick = () => {
  const rows = load();
  if (!rows.length) return say('No saved sessions yet.');
  const csv = ['date,seconds,goodPercent,alerts', ...rows.map(r => [r.date, r.seconds, r.goodPercent, r.alerts].join())].join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'posture-sessions.csv';
  a.click();
};

requestAnimationFrame(frame);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
