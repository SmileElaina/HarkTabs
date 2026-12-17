// 动态壁纸：★ 高级主题（流星雨 / 雨夜都市，都只有夜版）。下面先是流星雨，其它场景在 SCENES 里。
// look.js 在「★ 流星雨 + 壁纸 + 动态壁纸」都打开时加载并启动它。
// 一块铺满窗口的 <canvas> 垫在页面最底下（不挡点击），底图是湖畔山林的夜景（fx/meteor-night.jpg）：
//   · 镜头缓慢推移、跟着鼠标有一点视差；
//   · 流星带辉光和火星拖尾，颜色有白蓝 / 青绿 / 金色，只在天空里划过、到山脊消失，湖里有倒影；
//   · 隔一阵来一波流星雨，偶尔一颗大火流星把天空照亮一下；鼠标在天空上快速划过也会拖出一颗；
//   · 亮星闪烁带十字星芒，湖面波光、小屋灯光摇曳、岸边萤火虫、湖上薄雾流动。
// 省电：页面看不见就停（最小化、切到别的页面）；系统开了「减少动画」只画静态的一帧；最高约 60 帧。
(() => {
  if (window.FxLive) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  // 底图尺寸和场景坐标都是在底图上量的。手机竖屏用单独画的竖版底图（*-night-port.jpg），坐标另量一套（layout = 'port'）
  // U：竖版底图在手机上缩得更小，流星、星星、雾这些东西按 U 放大，看上去和电脑上差不多大
  const MLAY = {
    land: { IW: 1312, IH: 816, U: 1,
      // 天空下沿（山脊和树梢），从左到右；比真实山脊略高几像素，流星在山后面「消失」
      RIDGE: [[0, 400], [40, 352], [62, 405], [95, 412], [130, 405], [175, 420], [215, 430], [255, 452], [290, 462], [335, 440],
        [400, 452], [455, 478], [500, 500], [545, 494], [585, 492], [625, 505], [700, 535], [760, 536], [830, 526], [880, 526],
        [940, 505], [985, 495], [1040, 505], [1100, 486], [1140, 476], [1170, 470], [1205, 430], [1222, 418], [1262, 405], [1300, 392], [1312, 392]],
      LAKE: [[0, 735], [270, 690], [480, 676], [500, 640], [860, 640], [1060, 662], [1312, 690], [1312, 816], [0, 816]],
      AXIS: 634,              // 倒影的对称轴（湖岸线）
      CABIN: [200, 625],      // 小屋亮着的窗户
      SHORES: [[90, 470, 560, 665], [880, 1270, 590, 665]], // 萤火虫活动的两片岸边 [x0, x1, y0, y1]
      STARS: 70, STARY: 470, GLINTS: 46, GLINTY: 648, MIST: [612, 650], FLASHY: 600, SPAWNY: [-40, 230] },
    // 竖版：上面大半是银河和极光，下面雪山、山谷和湖，左下角小木屋
    port: { IW: 1376, IH: 3072, U: 1.7,
      RIDGE: [[0, 1950], [50, 1940], [120, 2000], [200, 2000], [300, 2040], [370, 2040], [450, 2020], [520, 2060], [660, 2100], [800, 2100],
        [920, 2080], [1020, 2040], [1100, 2020], [1180, 2040], [1280, 2000], [1340, 1970], [1376, 1950]],
      LAKE: [[0, 2600], [320, 2516], [960, 2510], [1280, 2600], [1376, 2660], [1376, 3072], [0, 3072]],
      AXIS: 2510, CABIN: [200, 2840],
      SHORES: [[0, 480, 2560, 2900], [920, 1376, 2690, 2880]],
      STARS: 150, STARY: 1900, GLINTS: 70, GLINTY: 2525, MIST: [2490, 2560], FLASHY: 2400, SPAWNY: [-80, 1100] }
  };
  let IW = 1312, IH = 816, U = 1, RIDGE, LAKE, AXIS, CABIN, SHORES, ML = MLAY.land;
  let layout = 'land';
  function applyLayout() {
    if (SCENES[scene]) { SCENES[scene].layout(layout); return; }
    ML = MLAY[layout] || MLAY.land;
    ({ IW, IH, U, RIDGE, LAKE, AXIS, CABIN, SHORES } = ML);
  }
  const COLORS = [[200, 220, 255], [200, 220, 255], [200, 220, 255], [170, 255, 220], [255, 214, 150]]; // 白蓝居多，偶尔青绿、金色

  let paused = false; // 手机：这一页不在前台（切到别的账号 / App 退到后台）时暂停
  let cv = null, ctx = null, img = null, raf = 0, running = false, enabled = false, noImg = false, src = 'fx/meteor-night.jpg', maskUrl = '', veil = '', scene = 'meteor';
  let dprMax = 1.5; // 电脑最多 1.5 倍；手机（不接手指的那种）用 2 倍，竖版底图才不糊
  let W = 0, H = 0, dpr = 1, k0 = 1, sky = null, lake = null, skyFill = null;
  let stars = [], meteors = [], sparks = [], glints = [], mists = [], flies = [];
  let last = 0, nextAt = 0, burstAt = 0, bolideAt = 0, flash = 0, flashCol = COLORS[0];
  let camAt = 0, extMouse = false, px = 0, py = 0, tx = 0, ty = 0, view = { k: 1, ox: 0, oy: 0 }, mouse = null, mouseAt = 0;
  // geo：这个视图在窗口里的位置和窗口大小（main.js 发来）。有它时按整个窗口铺、只画自己那一块，
  // 侧栏、标题栏和页面的画面就能拼成一张；没有它就按自己的窗口铺
  let geo = null;
  const rnd = (a, b) => a + Math.random() * (b - a);
  // 星星、波光、萤火虫的位置用固定种子：几个视图各画各的，也是同一片星空
  let seed = 0;
  const srnd = (a, b) => { seed = (seed + 0x6D2B79F5) | 0; let t = seed; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return a + ((t ^ t >>> 14) >>> 0) / 4294967296 * (b - a); };
  const spick = a => a[srnd(0, a.length) | 0];
  // 动画时间用墙上时钟：几个视图的推移、闪烁步调一致
  const now = () => Date.now() - 1.7e12;
  const pick = a => a[Math.random() * a.length | 0];
  const path = pts => { const p = new Path2D(); pts.forEach(([x, y], i) => p[i ? 'lineTo' : 'moveTo'](x, y)); p.closePath(); return p; };
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  function build() {
    seed = 20261118;
    meteors = []; sparks = [];
    applyLayout();
    if (SCENES[scene]) { SCENES[scene].build(); return; }
    sky = path([[-200, -400], [IW + 200, -400], [IW + 200, RIDGE[RIDGE.length - 1][1]], ...RIDGE.slice().reverse(), [-200, RIDGE[0][1]]]);
    skyFill = sky;
    lake = path([[-200, LAKE[0][1]], ...LAKE, [-200, IH + 200]]);
    const tmp = document.createElement('canvas').getContext('2d');
    stars = [];
    while (stars.length < ML.STARS) { const x = srnd(0, IW), y = srnd(0, ML.STARY); if (tmp.isPointInPath(sky, x, y)) stars.push({ x, y, r: srnd(0.5, 1.4) * U, p: srnd(0, 6.28), s: srnd(0.4, 1.6), glint: srnd(0, 1) < 0.18 }); }
    glints = [];
    while (glints.length < ML.GLINTS) { const x = srnd(0, IW), y = srnd(ML.GLINTY, IH); if (tmp.isPointInPath(lake, x, y)) glints.push({ x, y, len: srnd(5, 22) * U * (layout === 'port' ? 1 : y / IH), p: srnd(0, 6.28), s: srnd(0.4, 1.3), d: srnd(-4, 4) }); }
    mists = [0, 1, 2].map(i => ({ x0: srnd(0, IW), y: srnd(ML.MIST[0], ML.MIST[1]), rx: srnd(240, 380) * U, ry: srnd(16, 30) * U, v: srnd(6, 14) * U * (i % 2 ? 1 : -1), a: srnd(0.05, 0.09) }));
    flies = [];
    for (let i = 0; i < 22; i++) { const s = spick(SHORES); flies.push({ bx: srnd(s[0], s[1]), by: srnd(s[2], s[3]), ax: srnd(8, 26) * U, ay: srnd(4, 12) * U, fx: srnd(0.15, 0.4), fy: srnd(0.2, 0.5), p: srnd(0, 6.28), b: srnd(0.4, 1.1) }); }
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, dprMax);
    W = Math.max(1, Math.round(innerWidth * dpr)); H = Math.max(1, Math.round(innerHeight * dpr));
    cv.width = W; cv.height = H;
    const gw = geo ? geo.w * dpr : W, gh = geo ? geo.h * dpr : H;
    k0 = Math.max(gw / IW, gh / IH);
    if (!running) draw(now(), true);
  }

  // 镜头：放大 6% 留出余量，慢慢推拉平移，再叠一点鼠标视差（都是底图像素）
  // 底图读不出来（noImg）时只画流星等动效、透出页面自己的静态壁纸（center/cover），镜头就不能动，否则和底下的图对不上
  function camera(t) {
    const gw = geo ? geo.w * dpr : W, gh = geo ? geo.h * dpr : H, gx = geo ? geo.x * dpr : 0, gy = geo ? geo.y * dpr : 0;
    if (noImg) { view = { k: k0, ox: (gw - IW * k0) / 2 - gx, oy: (gh - IH * k0) / 2 - gy }; return; }
    const s = t / 1000, z = 1.06 + 0.02 * Math.sin(s / 38);
    // 视差按时间平滑（不按帧数），几个视图帧率不同也一起动；拼接时鼠标位置由 main.js 统一发来（FxLive.mouse）
    const dtc = Math.max(0, Math.min(0.1, (t - camAt) / 1000)); camAt = t;
    const kk = 1 - Math.exp(-dtc * 2.4); px += (tx - px) * kk; py += (ty - py) * kk;
    const panX = (14 * Math.sin(s / 47) + px * 12) * U, panY = (7 * Math.cos(s / 59) + py * 6) * U;
    const k = k0 * z;
    view = { k, ox: (gw - IW * k) / 2 - panX * k - gx, oy: (gh - IH * k) / 2 - panY * k - gy };
  }

  // 流星：自然的从右上往左下；鼠标划的沿鼠标方向；big = 大火流星
  function spawn(o = {}) {
    const big = !!o.big, ang = rnd(2.42, 2.78);
    meteors.push({
      x: o.x ?? rnd(IW * 0.2, IW * 1.1), y: o.y ?? rnd(ML.SPAWNY[0], ML.SPAWNY[1]),
      vx: o.vx ?? Math.cos(ang), vy: o.vy ?? Math.sin(ang),
      v: o.v ?? (big ? rnd(380, 520) : rnd(520, 950)) * U, len: (big ? rnd(260, 380) : rnd(110, 240)) * U,
      w: (big ? rnd(2.4, 3.2) : rnd(0.9, 1.8)) * U, life: 0, max: big ? rnd(1.6, 2.1) : rnd(0.7, 1.3),
      c: big ? pick([[170, 255, 220], [255, 214, 150]]) : (o.c || pick(COLORS)), big
    });
    if (big) { flash = 1; flashCol = meteors[meteors.length - 1].c; }
  }

  function streak(m, f, a) {
    const ex = m.x - m.vx * m.len, ey = m.y - m.vy * m.len;
    ctx.lineCap = 'round';
    // 外层辉光
    let g = ctx.createLinearGradient(m.x, m.y, ex, ey);
    g.addColorStop(0, rgba(m.c, 0.32 * f * a)); g.addColorStop(1, rgba(m.c, 0));
    ctx.strokeStyle = g; ctx.lineWidth = m.w * 5;
    ctx.beginPath(); ctx.moveTo(m.x, m.y); ctx.lineTo(ex, ey); ctx.stroke();
    // 亮芯
    g = ctx.createLinearGradient(m.x, m.y, ex, ey);
    g.addColorStop(0, `rgba(255,255,255,${f * a})`); g.addColorStop(0.2, rgba(m.c, 0.75 * f * a)); g.addColorStop(1, rgba(m.c, 0));
    ctx.strokeStyle = g; ctx.lineWidth = m.w;
    ctx.beginPath(); ctx.moveTo(m.x, m.y); ctx.lineTo(ex, ey); ctx.stroke();
    // 头部的光晕
    const r = m.w * (m.big ? 9 : 6), rg = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, r);
    rg.addColorStop(0, `rgba(255,255,255,${f * a})`); rg.addColorStop(0.3, rgba(m.c, 0.5 * f * a)); rg.addColorStop(1, rgba(m.c, 0));
    ctx.fillStyle = rg; ctx.fillRect(m.x - r, m.y - r, r * 2, r * 2);
  }

  function draw(t, still) {
    const dt = still ? 0 : Math.max(0, Math.min(0.05, (t - last) / 1000 || 0)); last = t;
    const s = t / 1000;
    camera(t);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    if (noImg) ctx.clearRect(0, 0, W, H); else { ctx.fillStyle = SCENES[scene] ? SCENES[scene].bg : '#0b0d24'; ctx.fillRect(0, 0, W, H); }
    ctx.setTransform(view.k, 0, 0, view.k, view.ox, view.oy);
    if (img && img.complete && img.naturalWidth) ctx.drawImage(img, 0, 0, IW, IH);
    if (veil && !noImg) { ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = veil; ctx.fillRect(0, 0, W, H); ctx.restore(); } // Hark 页面：和静态壁纸一样盖一层薄纱，字更清楚
    ctx.globalCompositeOperation = 'lighter';
    if (SCENES[scene]) { SCENES[scene].draw(s, dt, still, t); ctx.globalCompositeOperation = 'source-over'; ctx.setTransform(1, 0, 0, 1, 0, 0); return; }

    // 大火流星把天空照亮一下
    if (flash > 0.01) {
      ctx.fillStyle = rgba(flashCol, 0.14 * flash); ctx.fill(skyFill);
      ctx.save(); ctx.clip(lake); ctx.fillStyle = rgba(flashCol, 0.06 * flash); ctx.fillRect(0, ML.FLASHY, IW, IH); ctx.restore();
      flash *= Math.pow(0.12, dt);
    }
    // 亮星：闪烁，少数带十字星芒
    for (const st of stars) {
      const a = still ? 0.7 : Math.max(0, 0.35 + 0.65 * Math.sin(st.p + s * st.s));
      ctx.fillStyle = `rgba(255,255,255,${a})`;
      ctx.beginPath(); ctx.arc(st.x, st.y, st.r, 0, 6.283); ctx.fill();
      if (st.glint && a > 0.6) {
        const L = st.r * 7 * a; ctx.strokeStyle = `rgba(210,225,255,${(a - 0.6) * 1.2})`; ctx.lineWidth = 0.5;
        ctx.beginPath(); ctx.moveTo(st.x - L, st.y); ctx.lineTo(st.x + L, st.y); ctx.moveTo(st.x, st.y - L); ctx.lineTo(st.x, st.y + L); ctx.stroke();
      }
    }
    // 湖面波光：一闪一闪的横向细光，慢慢漂
    for (const g of glints) {
      const a = Math.pow(Math.max(0, Math.sin(g.p + s * g.s)), 4) * 0.5;
      if (a < 0.02) continue;
      const x = g.x + g.d * Math.sin(s * 0.3 + g.p);
      ctx.strokeStyle = `rgba(190,220,255,${a})`; ctx.lineWidth = 0.7 * U;
      ctx.beginPath(); ctx.moveTo(x - g.len / 2, g.y); ctx.lineTo(x + g.len / 2, g.y); ctx.stroke();
    }
    // 小屋灯光摇曳（窗户和水里的倒影）
    const fl = 0.75 + 0.15 * Math.sin(s * 7.3) + 0.1 * Math.sin(s * 13.1 + 1.7);
    for (const [y, r, a] of [[CABIN[1], 46 * U, 0.28], [AXIS * 2 - CABIN[1], 34 * U, 0.16]]) {
      const rg = ctx.createRadialGradient(CABIN[0], y, 0, CABIN[0], y, r);
      rg.addColorStop(0, `rgba(255,170,80,${a * fl})`); rg.addColorStop(1, 'rgba(255,170,80,0)');
      ctx.fillStyle = rg; ctx.fillRect(CABIN[0] - r, y - r, r * 2, r * 2);
    }

    if (!still) {
      if (t >= nextAt) { spawn(); nextAt = t + rnd(900, 2800); }
      if (t >= burstAt) { const n = 4 + (Math.random() * 4 | 0); for (let i = 0; i < n; i++) setTimeout(() => running && spawn(), i * rnd(90, 260)); burstAt = t + rnd(16000, 28000); }
      if (t >= bolideAt) { spawn({ big: true }); bolideAt = t + rnd(35000, 60000); }
    }
    // 流星 + 火星：只画在天上；倒影画在湖里
    meteors = meteors.filter(m => {
      m.life += dt; m.x += m.vx * m.v * dt; m.y += m.vy * m.v * dt;
      const f = Math.min(1, m.life * 6) * Math.max(0, 1 - m.life / m.max);
      if (f <= 0 || m.x < -m.len - 200 || m.x > IW + m.len + 200 || m.y > IH + m.len) return false;
      const n = m.big ? 4 : 1 + (Math.random() < 0.6 ? 1 : 0);
      for (let i = 0; i < n && f > 0.15; i++) sparks.push({ x: m.x, y: m.y, vx: m.vx * m.v * 0.08 + rnd(-18, 18) * U, vy: m.vy * m.v * 0.08 + rnd(-18, 18) * U,
        life: 0, max: rnd(0.35, m.big ? 1.1 : 0.7), r: rnd(0.4, m.big ? 1.3 : 0.9) * U, c: m.c });
      ctx.save(); ctx.clip(sky); streak(m, f, 1); ctx.restore();
      ctx.save(); ctx.clip(lake); ctx.translate(0, AXIS * 2); ctx.scale(1, -1); streak(m, f, m.big ? 0.4 : 0.26); ctx.restore();
      return true;
    });
    if (sparks.length) {
      ctx.save(); ctx.clip(sky);
      sparks = sparks.filter(p => {
        p.life += dt; if (p.life >= p.max) return false;
        p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 1 - 2 * dt; p.vy = p.vy * (1 - 2 * dt) + 12 * U * dt;
        const a = (1 - p.life / p.max) * (0.6 + 0.4 * Math.sin(p.life * 40));
        ctx.fillStyle = rgba(p.c, a); ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.283); ctx.fill();
        return true;
      });
      ctx.restore();
    }
    // 湖上的薄雾，左右慢慢流
    ctx.globalCompositeOperation = 'source-over';
    for (const m of mists) {
      const span = IW + m.rx * 2; m.x = ((m.x0 + m.v * s) % span + span) % span - m.rx; // 按时间算位置，几个视图一致
      ctx.save(); ctx.translate(m.x, m.y); ctx.scale(1, m.ry / m.rx);
      const rg = ctx.createRadialGradient(0, 0, 0, 0, 0, m.rx);
      rg.addColorStop(0, `rgba(180,200,235,${m.a})`); rg.addColorStop(1, 'rgba(180,200,235,0)');
      ctx.fillStyle = rg; ctx.fillRect(-m.rx, -m.rx, m.rx * 2, m.rx * 2); ctx.restore();
    }
    // 萤火虫
    ctx.globalCompositeOperation = 'lighter';
    for (const f of flies) {
      const a = still ? 0.5 : Math.pow(Math.max(0, Math.sin(f.p * 3 + s * f.b)), 3);
      if (a < 0.03) continue;
      const x = f.bx + f.ax * Math.sin(s * f.fx + f.p), y = f.by + f.ay * Math.sin(s * f.fy + f.p * 1.7);
      const fr = 5 * U, rg = ctx.createRadialGradient(x, y, 0, x, y, fr);
      rg.addColorStop(0, `rgba(235,255,160,${a})`); rg.addColorStop(0.35, `rgba(200,255,120,${0.35 * a})`); rg.addColorStop(1, 'rgba(200,255,120,0)');
      ctx.fillStyle = rg; ctx.fillRect(x - fr, y - fr, fr * 2, fr * 2);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  function loop(t) {
    if (!running) return;
    raf = requestAnimationFrame(loop);
    t = now();
    if (t - last < 15) return;
    draw(t, false);
  }
  function sync() {
    const go = enabled && !paused && !document.hidden && !reduce.matches;
    if (go && !running) { running = true; last = now(); nextAt = last + 400; burstAt = last + rnd(5000, 9000); bolideAt = last + rnd(12000, 20000); raf = requestAnimationFrame(loop); }
    else if (!go && running) { running = false; cancelAnimationFrame(raf); if (enabled) draw(now(), true); }
  }
  // 鼠标：视差跟随；在天空上快速划过 → 沿划动方向拖出一颗流星（最多每 0.25 秒一颗）
  function onMove(e) {
    if (!enabled) return;
    if (!geo || !extMouse) { // 没有拼接：按自己的窗口算；拼接后用 main.js 发来的整窗口位置
      const gw = geo ? geo.w : innerWidth, gh = geo ? geo.h : innerHeight, gx = geo ? geo.x : 0, gy = geo ? geo.y : 0;
      tx = ((e.clientX + gx) / gw - 0.5) * 2; ty = ((e.clientY + gy) / gh - 0.5) * 2;
    }
    if (!running) return;
    const tnow = performance.now(), sx = e.clientX * dpr, sy = e.clientY * dpr;
    const x = (sx - view.ox) / view.k, y = (sy - view.oy) / view.k;
    if (SCENES[scene]) { if (mouse && SCENES[scene].move) SCENES[scene].move(x, y, x - mouse.x, y - mouse.y, Math.max(1, tnow - mouse.t)); mouse = { x, y, t: tnow }; return; }
    if (!sky) return;
    if (mouse) {
      const dx = x - mouse.x, dy = y - mouse.y, ms = Math.max(1, tnow - mouse.t), d = Math.hypot(dx, dy);
      if (d / ms > 0.6 && d > 2 && tnow - mouseAt > 250 && ctx.isPointInPath(sky, x, y)) {
        mouseAt = tnow;
        spawn({ x, y, vx: dx / d, vy: dy / d, v: Math.min(1300, Math.max(600, d / ms * 700)) });
      }
    }
    mouse = { x, y, t: tnow };
  }


  // ---------- 其它动态主题（同一块画布、同一套镜头 / 省电逻辑，只是画的东西不同） ----------
  const SCENES = {};

  // ★ 雨夜都市（fx/rain-night.jpg）：暖灯小屋的窗台，窗外是雨夜的城市。
  // 雨只落在窗玻璃上（fx/rain-mask.png 是玻璃的形状，白色 = 玻璃，挡在玻璃前的台灯、绿植、书和猫都是黑色）：
  //   · 玻璃上挂着大大小小的雨珠，不时有一颗滑下来、走走停停，拖出一道慢慢变淡的水痕；
  //   · 窗外细雨斜斜落下，霓虹招牌亮度起伏、偶尔接触不良闪两下，远处偶尔一道闪电把云层照亮；
  //   · 窗框上的小串灯一明一暗，台灯光慢慢呼吸，茶杯上的热气往上飘；
  //   · 鼠标在玻璃上快速划过会碰落一颗雨珠。
  // 雨先画在一块离屏画布上，再用玻璃形状裁一次，贴回主画布；遮罩读不出来时退回按玻璃的矩形范围裁。
  (() => {
    const RLAY = {
      land: { IW: 1312, IH: 816, U: 1, BEADS: 240, STREAKS: 110, RUNY: 300, BOLTH: 360,
        GLASS: [565, 0, 1312, 668], // 玻璃的外接矩形（大窗 + 右边一小扇） [x0, y0, x1, y1]
        NEON: [[985, 258, 26, [255, 90, 190]], [930, 295, 24, [70, 230, 255]], [1078, 398, 26, [70, 230, 255]], [1138, 238, 22, [255, 90, 190]],
          [596, 308, 22, [70, 220, 255]], [766, 268, 18, [70, 230, 255]], [836, 492, 18, [255, 80, 170]], [1032, 368, 16, [255, 110, 200]]], // [x, y, 半径, 颜色]
        BULBS: [[544, 13], [567, 12], [584, 34], [614, 25], [632, 41], [660, 36], [688, 49], [730, 38], [772, 50], [862, 43], [906, 17], [944, 12], [984, 9],
          [524, 29], [527, 76], [542, 109], [531, 154], [544, 196], [528, 223], [517, 238], [533, 251], [538, 282], [542, 323], [525, 336]], // 小串灯
        LAMP: [550, 405],  // 台灯
        MUG: [958, 640] },  // 茶杯口
      // 竖版：高楼落地窗俯瞰霓虹大街，左边窗帘和墙、左下是床，右下窗台上茶杯、招财猫和书；没有台灯
      port: { IW: 1376, IH: 3072, U: 1.8, BEADS: 320, STREAKS: 260, RUNY: 1500, BOLTH: 1200,
        GLASS: [272, 0, 1376, 2860],
        NEON: [[1120, 1106, 44, [255, 90, 190]], [1010, 1176, 40, [70, 230, 255]], [340, 1206, 40, [70, 220, 255]], [764, 1314, 30, [200, 240, 255]],
          [1290, 1376, 40, [70, 230, 255]], [780, 1930, 36, [255, 90, 190]], [660, 1970, 50, [70, 230, 255]], [1114, 2460, 40, [255, 80, 170]],
          [1300, 2160, 40, [70, 230, 255]], [536, 2380, 30, [70, 220, 255]]],
        BULBS: [[30, 400], [80, 356], [140, 370], [170, 316], [210, 324], [240, 280]],
        LAMP: null, MUG: [1016, 2876] }
    };
    let GLASS, NEON, BULBS, LAMP, MUG, RL = RLAY.land;
    let beads = [], runs = [], trails = [], streaks = [], steam = [], nextRun = 0, nextSteam = 0, boltAt = 0, bolt = 0, flick = [];
    let layer = null, lc = null, LQ = 1, mask = null, maskOk = false, maskSrc = '';
    const inGlass = (x, y) => x > GLASS[0] && x < GLASS[2] && y > GLASS[1] && y < GLASS[3];
    function bead(c, x, y, r, a) { // 一颗雨珠：底部暗边 + 顶部高光，像透镜
      const g = c.createRadialGradient(x, y + r * 0.35, r * 0.2, x, y, r);
      g.addColorStop(0, `rgba(180,205,255,${0.12 * a})`); g.addColorStop(0.75, `rgba(120,150,220,${0.2 * a})`); g.addColorStop(1, 'rgba(10,16,40,0)');
      c.fillStyle = g; c.beginPath(); c.arc(x, y, r, 0, 6.283); c.fill();
      c.fillStyle = `rgba(240,248,255,${0.6 * a})`; c.beginPath(); c.arc(x - r * 0.3, y - r * 0.35, Math.max(0.6, r * 0.22), 0, 6.283); c.fill();
    }
    function run(o = {}) {
      runs.push({ x: o.x ?? rnd(GLASS[0] + 20, GLASS[2] - 20), y: o.y ?? rnd(10, RL.RUNY), r: o.r ?? rnd(3.2, 5.5) * U, v: rnd(60, 140) * U, w: rnd(0, 6.28), life: 0, drop: 0 });
    }
    function ensureLayer() { // 离屏画布：和屏幕上的放大倍数差不多清楚（最多 2 倍，省内存）
      const q = Math.max(0.5, Math.min(2, view.k || 1)); // 竖版底图大，手机上缩着画，离屏画布也跟着缩，省内存
      if (layer && Math.abs(q - LQ) < 0.15) return;
      LQ = q; layer = layer || document.createElement('canvas');
      layer.width = Math.round((GLASS[2] - GLASS[0]) * LQ); layer.height = Math.round((GLASS[3] - GLASS[1]) * LQ);
      lc = layer.getContext('2d');
    }
    function loadMask() {
      const want = maskUrl || (typeof src === 'string' && !src.startsWith('data:') ? src.replace(/-night(-port)?\.jpg$/, '-mask$1.png') : '');
      if (!want || want === maskSrc) return;
      maskSrc = want; maskOk = false; mask = new Image();
      mask.onload = () => { maskOk = true; if (enabled && !running) draw(now(), true); };
      mask.onerror = () => { maskOk = false; };
      mask.src = want;
    }
    SCENES.rain = {
      bg: '#0a0c18',
      layout(l) {
        RL = RLAY[l] || RLAY.land;
        ({ IW, IH, U, GLASS, NEON, BULBS, LAMP, MUG } = RL);
        flick = NEON.map(() => ({ until: 0, next: 0 })); layer = null;
        maskSrc = ''; // 换了底图，遮罩也重新读
      },
      build() {
        beads = []; runs = []; trails = []; steam = [];
        for (let i = 0; i < RL.BEADS; i++) { const x = srnd(GLASS[0], GLASS[2]), y = srnd(GLASS[1], GLASS[3]); beads.push({ x, y, r: (srnd(0, 1) < 0.85 ? srnd(0.8, 2.2) : srnd(2.4, 4.2)) * U }); }
        streaks = [];
        for (let i = 0; i < RL.STREAKS; i++) streaks.push({ x: srnd(GLASS[0], GLASS[2] + 160 * U), y: srnd(-200, IH), l: srnd(18, 44) * U, v: srnd(520, 820) * U, a: srnd(0.06, 0.16) });
        loadMask();
      },
      draw(s, dt, still, t) {
        loadMask(); ensureLayer();
        // ---- 屋里：台灯光慢慢呼吸、小串灯一明一暗、茶杯热气 ----
        let g;
        if (LAMP) {
          const la = 0.07 + 0.025 * Math.sin(s * 0.7) + 0.01 * Math.sin(s * 2.9);
          g = ctx.createRadialGradient(LAMP[0], LAMP[1], 0, LAMP[0], LAMP[1], 170);
          g.addColorStop(0, `rgba(255,190,110,${la})`); g.addColorStop(1, 'rgba(255,190,110,0)');
          ctx.fillStyle = g; ctx.fillRect(LAMP[0] - 170, LAMP[1] - 170, 340, 340);
        }
        BULBS.forEach(([x, y], i) => {
          const a = still ? 0.3 : 0.12 + 0.3 * Math.pow(Math.max(0, Math.sin(s * (0.6 + (i % 5) * 0.13) + i * 1.9)), 2);
          const br = 9 * U; g = ctx.createRadialGradient(x, y, 0, x, y, br);
          g.addColorStop(0, `rgba(255,230,160,${a})`); g.addColorStop(1, 'rgba(255,200,120,0)');
          ctx.fillStyle = g; ctx.fillRect(x - br, y - br, br * 2, br * 2);
        });
        if (!still && t >= nextSteam) { steam.push({ x: MUG[0] + rnd(-10, 10) * U, y: MUG[1], life: 0, w: rnd(0, 6.28), r: rnd(5, 8) * U }); nextSteam = t + rnd(380, 700); }
        steam = steam.filter(p => {
          if (!still) p.life += dt;
          const k = p.life / 4; if (k >= 1) return false;
          const x = p.x + Math.sin(p.life * 1.6 + p.w) * 6 * k * 3 * U, y = p.y - p.life * 22 * U, r = p.r + k * 12 * U, a = 0.07 * Math.sin(Math.PI * k);
          g = ctx.createRadialGradient(x, y, 0, x, y, r);
          g.addColorStop(0, `rgba(255,245,235,${a})`); g.addColorStop(1, 'rgba(255,245,235,0)');
          ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2);
          return true;
        });
        if (steam.length > 14) steam.splice(0, steam.length - 14);

        // ---- 窗外和玻璃：都画在离屏画布上，最后按玻璃形状裁 ----
        const c = lc, ox = GLASS[0], oy = GLASS[1];
        c.setTransform(1, 0, 0, 1, 0, 0); c.globalCompositeOperation = 'source-over'; c.clearRect(0, 0, layer.width, layer.height);
        c.setTransform(LQ, 0, 0, LQ, -ox * LQ, -oy * LQ);
        c.globalCompositeOperation = 'lighter';
        // 远处闪电：云层亮一下再闪一次
        if (!still && t >= boltAt) { if (boltAt) bolt = 1; boltAt = t + rnd(35000, 70000); }
        if (bolt > 0.01) {
          g = c.createLinearGradient(0, 0, 0, RL.BOLTH);
          g.addColorStop(0, `rgba(180,190,255,${0.24 * bolt})`); g.addColorStop(1, 'rgba(180,190,255,0)');
          c.fillStyle = g; c.fillRect(GLASS[0], 0, GLASS[2] - GLASS[0], RL.BOLTH);
          bolt *= Math.pow(0.08, dt); if (bolt < 0.4 && bolt > 0.35 && Math.random() < 0.5) bolt = 0.8; // 第二下
        }
        // 霓虹：亮度慢慢起伏，偶尔接触不良，快速闪两下
        NEON.forEach(([x, y, r, col], i) => {
          const f = flick[i];
          if (!still && t >= f.next) { f.until = t + rnd(120, 420); f.next = t + rnd(6000, 22000) * (i % 3 + 1); }
          let a = 0.22 + 0.07 * Math.sin(s * 1.3 + i * 1.7);
          if (!still && t < f.until) a *= Math.sin((f.until - t) / 28) > 0 ? 0.15 : 1.25;
          const gg = c.createRadialGradient(x, y, 0, x, y, r * 2.2);
          gg.addColorStop(0, rgba(col, a)); gg.addColorStop(1, rgba(col, 0));
          c.fillStyle = gg; c.fillRect(x - r * 2.2, y - r * 2.2, r * 4.4, r * 4.4);
        });
        // 窗外的雨：斜斜的细线
        c.lineWidth = 0.9 * U; c.lineCap = 'round';
        for (const r of streaks) {
          const y = ((r.y + s * r.v) % (IH + 260 * U)) - 200, x = r.x - (y + 200) * 0.18;
          c.strokeStyle = `rgba(200,215,255,${r.a})`; c.beginPath(); c.moveTo(x, y); c.lineTo(x - r.l * 0.18, y + r.l); c.stroke();
        }
        // 玻璃上的雨珠
        c.globalCompositeOperation = 'source-over';
        for (const b of beads) bead(c, b.x, b.y, b.r, 1);
        // 水痕：滑过的地方留一道细细的湿痕，慢慢淡掉
        trails = trails.filter(p => { if (!still) p.a -= dt * 0.12; if (p.a <= 0) return false; c.fillStyle = `rgba(175,205,255,${0.06 * p.a})`; c.fillRect(p.x - p.w / 2, p.y, p.w, 3 * U); return true; });
        if (trails.length > 1600) trails.splice(0, trails.length - 1600);
        // 滑落的大雨珠：走走停停、左右轻轻摆，沿途留下小水珠
        if (!still && t >= nextRun) { run(); nextRun = t + rnd(1200, 3800); }
        runs = runs.filter(d => {
          if (!still) {
            d.life += dt;
            const sp = d.v * (0.55 + 0.45 * Math.sin(d.life * 2.3 + d.w) ** 2);
            d.y += sp * dt; d.x += Math.sin(d.life * 3 + d.w) * 8 * U * dt;
            trails.push({ x: d.x, y: d.y, w: d.r * 1.2, a: 1 });
            d.drop += sp * dt; if (d.drop > rnd(30, 70) * U) { d.drop = 0; beads.push({ x: d.x + rnd(-1.5, 1.5) * U, y: d.y - d.r * 2, r: rnd(0.7, 1.6) * U, tmp: 1 }); }
          }
          if (d.y > GLASS[3] + 10) return false;
          bead(c, d.x, d.y, d.r, 1.3);
          return true;
        });
        if (beads.length > RL.BEADS + 160) beads = beads.filter((b, i) => !b.tmp || i > beads.length - 120);
        // 按玻璃形状裁掉：挡在玻璃前的东西上不会有雨
        c.setTransform(1, 0, 0, 1, 0, 0);
        if (maskOk && mask.naturalWidth) {
          c.globalCompositeOperation = 'destination-in';
          const sx = mask.naturalWidth / IW, sy = mask.naturalHeight / IH;
          c.drawImage(mask, ox * sx, oy * sy, (GLASS[2] - ox) * sx, (GLASS[3] - oy) * sy, 0, 0, layer.width, layer.height);
        }
        c.globalCompositeOperation = 'source-over';
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(layer, ox, oy, GLASS[2] - ox, GLASS[3] - oy);
      },
      move(x, y, dx, dy, ms) { const d = Math.hypot(dx, dy); if (d / ms > 0.6 && inGlass(x, y) && runs.length < 12) run({ x, y, r: rnd(3.5, 5.5) * U }); }
    };
  })();

  let keep = 0;
  window.FxLive = {
    mouse(x, y) { if (!isFinite(x) || !isFinite(y)) return; extMouse = true; tx = x; ty = y; },
    pause(p) { paused = !!p; sync(); },
    geo(g) { geo = g && g.w > 0 && g.h > 0 ? g : null; if (cv && enabled) resize(); },
    // opts.src：底图地址；opts.veil：盖在底图上的薄纱颜色（Hark 页面里由 main.js 注入时传 data: 地址和薄纱）
    set(on, opts) {
      if (on) {
        if (!cv) {
          cv = document.createElement('canvas'); cv.id = 'fx-live';
          // display 加 important：Hark 页面的换肤样式会把页面里的 canvas 都藏起来
          cv.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;z-index:-1;pointer-events:none;display:block!important';
          ctx = cv.getContext('2d');
          if (opts && SCENES[opts.scene]) scene = opts.scene;
          if (opts && opts.layout === 'port') layout = 'port';
          if (opts && opts.touch === false) dprMax = 2;
          addEventListener('resize', () => cv && cv.isConnected && resize());
          // 手机（opts.touch === false）不接手指：不视差、不划出流星，其余动画照常
          if (!opts || opts.touch !== false) addEventListener('pointermove', onMove, { passive: true });
          document.addEventListener('visibilitychange', sync);
          reduce.addEventListener?.('change', sync);
          if (opts && typeof opts.src === 'string' && opts.src) src = opts.src;
          if (opts && typeof opts.veil === 'string') veil = opts.veil;
          if (opts && typeof opts.mask === 'string') maskUrl = opts.mask;
          build();
          img = new Image(); img.onload = () => enabled && !running && draw(now(), true);
          img.onerror = () => { noImg = true; if (enabled && !running) draw(now(), true); };
          img.src = src;
        }
        else if (opts && ((opts.scene || 'meteor') !== scene || (opts.layout === 'port' ? 'port' : 'land') !== layout)) { // 换了动态主题或横竖屏：换场景、换底图
          scene = SCENES[opts.scene] ? opts.scene : 'meteor'; layout = opts.layout === 'port' ? 'port' : 'land'; noImg = false;
          if (typeof opts.src === 'string' && opts.src) { src = opts.src; img.src = src; }
          maskUrl = typeof opts.mask === 'string' ? opts.mask : '';
          build();
          if (typeof opts.veil === 'string') veil = opts.veil;
          if (enabled) resize(); // 底图尺寸可能变了，重新算铺满的倍数
        }
        if (!cv.isConnected) document.body.prepend(cv);
        if (!enabled) { enabled = true; resize(); }
        // Hark 页面（React）载入时会把整页重画一遍，刚插进去的画布会被删掉，只剩静态壁纸：
        // 开着的时候每秒看一眼，被删了就放回去（只是一个判断，不耗电）
        if (!keep) keep = setInterval(() => { if (enabled && cv && !cv.isConnected && document.body) { document.body.prepend(cv); resize(); sync(); } }, 1000);
      } else {
        enabled = false;
        if (keep) { clearInterval(keep); keep = 0; }
        if (cv) cv.remove();
        meteors = []; sparks = [];
      }
      sync();
    }
  };
})();
