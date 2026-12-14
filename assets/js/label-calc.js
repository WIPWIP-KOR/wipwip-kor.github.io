/* 바코드 라벨 A4 일괄 인쇄
 *
 * 코드 목록(한 줄에 하나)을 A4 라벨지 칸에 맞춰 배치하고 브라우저 인쇄로 내보낸다.
 * 그리는 일은 바코드·QR 생성기와 같은 두 라이브러리가 한다 (외부 CDN 없음).
 *
 *   QR      — assets/js/vendor/qrcode-generator.js  (Kazuhiko Arase, MIT)
 *   1차원   — assets/js/vendor/jsbarcode.all.min.js (Johan Lindell, MIT)
 *
 * - 칸 위치는 전부 mm 로 잡는다. 화면 미리보기는 같은 페이지를 축소(transform)해서
 *   보여주고, 인쇄할 때는 축소하지 않은 복제본을 body 바로 아래로 옮겨 그것만 찍는다.
 * - @page { size: A4; margin: 0 } 는 인쇄 버튼을 누를 때만 넣는다. style.css 에 두면
 *   사이트의 다른 페이지 인쇄까지 여백 0 이 된다.
 * - 바코드는 SVG 를 칸 크기에 맞춰 비율 유지로 늘린다. 가장 얇은 막대의 실제 폭을
 *   계산해서 너무 가늘면 경고한다.
 * - 입력 내용은 어디로도 보내지 않는다.
 */
(function () {
  'use strict';

  var form = document.getElementById('calc-form');
  var preview = document.getElementById('ls-preview');
  var printArea = document.getElementById('ls-print-area');
  if (!form || !preview || !printArea) return;
  if (typeof window.qrcode !== 'function' || typeof window.JsBarcode !== 'function') {
    preview.textContent = '라벨 스크립트를 불러오지 못했습니다. 페이지를 새로 고쳐 보세요.';
    return;
  }
  window.qrcode.stringToBytes = window.qrcode.stringToBytesFuncs['UTF-8'];

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var PAGE_W = 210, PAGE_H = 297;          /* A4, mm */
  var MAX_LABELS = 3000;                   /* 브라우저가 멈추지 않을 만큼 */
  var MIN_MODULE_MM = 0.2;                 /* 이보다 가는 막대는 경고 */
  var el = function (id) { return document.getElementById(id); };
  var statusEl = el('ls-status');
  var metaEl = el('ls-meta');
  var btnPrint = el('ls-print');

  /* 대표 라벨지 규격. 칸 묶음은 종이 가운데에 놓는다 (위치 보정으로 미세 조정). */
  var SHEETS = {
    'a4-21': { cols: 3, rows: 7,  w: 63.5, h: 38.1, gx: 2.5, gy: 0 },
    'a4-24': { cols: 3, rows: 8,  w: 64,   h: 34,   gx: 2.5, gy: 0 },
    'a4-65': { cols: 5, rows: 13, w: 38.1, h: 21.2, gx: 2.5, gy: 0 }
  };

  /* 형식별 규칙. digits 는 체크 숫자를 뺀 자릿수, quiet 는 양옆 빈 칸(막대 폭 단위). */
  var TYPES = {
    CODE128: { label: 'Code 128', quiet: 10 },
    EAN13:   { label: 'EAN-13', quiet: 11, digits: 12 },
    EAN8:    { label: 'EAN-8', quiet: 7, digits: 7 },
    UPC:     { label: 'UPC-A', quiet: 9, digits: 11 },
    CODE39:  { label: 'Code 39', quiet: 10 },
    qr:      { label: 'QR 코드', quiet: 4 }
  };

  function gs1Check(body) {
    var sum = 0;
    for (var i = body.length - 1, w = 3; i >= 0; i--, w = 4 - w) sum += (+body.charAt(i)) * w;
    return (10 - (sum % 10)) % 10;
  }

  /* 한 줄 검증 → { data } 또는 { error } */
  function checkCode(type, raw) {
    var t = TYPES[type];
    if (type === 'qr') return { data: raw };
    if (t.digits) {
      var d = raw.replace(/[\s-]/g, '');
      if (!/^[0-9]+$/.test(d)) return { error: '숫자만 넣을 수 있습니다' };
      if (d.length === t.digits) return { data: d + gs1Check(d) };
      if (d.length === t.digits + 1) {
        var want = gs1Check(d.slice(0, -1));
        if (+d.charAt(d.length - 1) !== want) return { error: '마지막 자리(체크 숫자)가 틀렸습니다. 맞는 값은 ' + want };
        return { data: d };
      }
      return { error: t.digits + '자리 또는 ' + (t.digits + 1) + '자리여야 합니다 (지금 ' + d.length + '자리)' };
    }
    if (type === 'CODE128') {
      if (!/^[\x20-\x7E]+$/.test(raw)) return { error: '영문·숫자·키보드 기호만 됩니다. 한글은 QR 코드를 쓰세요' };
      return { data: raw };
    }
    if (type === 'CODE39') {
      var u = raw.toUpperCase();
      if (!/^[0-9A-Z\-. $\/+%]+$/.test(u)) return { error: '영문·숫자·공백과 - . $ / + % 만 됩니다' };
      return { data: u };
    }
    return { error: '알 수 없는 형식' };
  }

  /* "코드,글자1,글자2" 또는 탭 구분. 쉼표로 나눌 때는 셋째 칸부터 다시 합친다
     ("A-1,볼펜,1,500원" → 둘째 줄 "1,500원"). 탭이 있으면 탭만 구분자로 본다. */
  function parseLine(line) {
    var parts = line.indexOf('\t') >= 0 ? line.split('\t') : line.split(',');
    var code = (parts[0] || '').trim();
    var l1 = (parts[1] || '').trim();
    var l2 = parts.length > 2 ? parts.slice(2).join(line.indexOf('\t') >= 0 ? ' ' : ',').trim() : '';
    return { code: code, l1: l1, l2: l2 };
  }

  function num(id, min, max, fallback) {
    var n = parseFloat(form.elements[id].value);
    if (isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  function fillSheetFields(key) {
    var s = SHEETS[key];
    if (!s) return;
    ['cols', 'rows', 'w', 'h', 'gx', 'gy'].forEach(function (k) { form.elements[k].value = s[k]; });
  }

  function layout() {
    var L = {
      cols: Math.round(num('cols', 1, 10, 3)),
      rows: Math.round(num('rows', 1, 30, 7)),
      w: num('w', 10, 200, 63.5),
      h: num('h', 5, 280, 38.1),
      gx: num('gx', 0, 30, 0),
      gy: num('gy', 0, 30, 0),
      dx: num('dx', -20, 20, 0),
      dy: num('dy', -20, 20, 0)
    };
    L.totalW = L.cols * L.w + (L.cols - 1) * L.gx;
    L.totalH = L.rows * L.h + (L.rows - 1) * L.gy;
    L.left = (PAGE_W - L.totalW) / 2 + L.dx;
    L.top = (PAGE_H - L.totalH) / 2 + L.dy;
    L.perPage = L.cols * L.rows;
    return L;
  }

  /* ── 코드 그리기 ───────────────────────────────────────────────── */
  function barSvg(type, data, showCode) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    var ok = true;
    window.JsBarcode(svg, data, {
      format: type, width: 2, height: 60, margin: TYPES[type].quiet * 2,
      displayValue: showCode, fontSize: 16, textMargin: 2, font: 'monospace',
      lineColor: '#000000', background: '#ffffff',
      valid: function (v) { ok = v; }
    });
    if (!ok) return null;
    var w = parseFloat(svg.getAttribute('width')), h = parseFloat(svg.getAttribute('height'));
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.removeAttribute('style');
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.setAttribute('shape-rendering', 'crispEdges');
    return { svg: svg, vw: w, vh: h, modules: w / 2 };
  }

  function qrSvg(data) {
    var qr = window.qrcode(0, 'M');
    qr.addData(data, 'Byte');
    qr.make();
    var n = qr.getModuleCount(), m = TYPES.qr.quiet, size = n + m * 2, d = '';
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (qr.isDark(r, c)) d += 'M' + (c + m) + ' ' + (r + m) + 'h1v1h-1z';
      }
    }
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.setAttribute('shape-rendering', 'crispEdges');
    var bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('width', size); bg.setAttribute('height', size); bg.setAttribute('fill', '#ffffff');
    var p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d); p.setAttribute('fill', '#000000');
    svg.appendChild(bg); svg.appendChild(p);
    return { svg: svg, vw: size, vh: size, modules: size };
  }

  /* 칸 하나. 글자 크기는 칸 높이에 비례하되 읽을 수 있는 범위로 묶는다. */
  function makeLabel(item, L, isQR, outline) {
    var box = document.createElement('div');
    box.className = 'ls-label' + (isQR ? ' ls-label-qr' : '') + (outline ? ' ls-outline' : '');
    box.style.width = L.w + 'mm';
    box.style.height = L.h + 'mm';
    var pad = Math.min(2, L.h * 0.06);
    box.style.padding = pad + 'mm';
    var font = Math.max(1.8, Math.min(3.6, L.h * 0.09));   /* mm */
    box.style.fontSize = font + 'mm';
    if (!item) return box;

    var codeWrap = document.createElement('div');
    codeWrap.className = 'ls-code';
    codeWrap.appendChild(item.svg.cloneNode(true));
    box.appendChild(codeWrap);

    var lines = [item.l1, item.l2];
    if (isQR && item.showCode) lines.push(item.data);
    var texts = lines.filter(Boolean);
    if (texts.length) {
      var t = document.createElement('div');
      t.className = 'ls-text';
      texts.forEach(function (s, i) {
        var p = document.createElement('p');
        p.className = i === 0 ? 'ls-l1' : 'ls-l2';
        p.textContent = s;
        t.appendChild(p);
      });
      box.appendChild(t);
    }
    return box;
  }

  /* 실제 인쇄 크기에서 가장 얇은 막대(또는 QR 한 칸)가 몇 mm 인지 추정한다 */
  function moduleMM(item, L, isQR) {
    var pad = Math.min(2, L.h * 0.06);
    var font = Math.max(1.8, Math.min(3.6, L.h * 0.09));
    var lines = (item.l1 ? 1 : 0) + (item.l2 ? 1 : 0) + (isQR && item.showCode ? 1 : 0);
    var boxW = L.w - pad * 2, boxH = L.h - pad * 2;
    if (isQR) {
      boxW = lines ? Math.min(boxH, boxW * 0.55) : boxW;
    } else {
      boxH -= lines * font * 1.25;
    }
    var scale = Math.min(boxW / item.vw, boxH / item.vh);   /* mm per viewBox unit */
    return isQR ? scale : scale * 2;                         /* 1차원은 막대 1개 = 2 단위 */
  }

  /* ── 화면 ──────────────────────────────────────────────────────── */
  var pages = [];   /* 마지막으로 만든 페이지(축소 전) */

  function setStatus(msg, warn) {
    statusEl.textContent = '';
    statusEl.hidden = !msg;
    statusEl.classList.toggle('calc-note-good', !warn);
    if (!msg) return;
    if (Array.isArray(msg)) {
      var ul = document.createElement('ul');
      msg.forEach(function (m) { var li = document.createElement('li'); li.textContent = m; ul.appendChild(li); });
      statusEl.appendChild(ul);
    } else {
      statusEl.textContent = msg;
    }
  }

  function render() {
    var type = form.elements.type.value;
    var isQR = type === 'qr';
    var showCode = el('ls-showcode').checked;
    var outline = el('ls-outline').checked;
    var copies = Math.round(num('copies', 1, 500, 1));
    var start = Math.round(num('start', 1, 200, 1));
    var L = layout();

    preview.textContent = '';
    pages = [];
    btnPrint.disabled = true;
    metaEl.textContent = '';

    if (L.totalW > PAGE_W || L.totalH > PAGE_H) {
      setStatus('칸 크기와 간격을 합치면 A4(210×297mm)보다 큽니다. 세부 설정의 값을 확인하세요.', true);
      return;
    }

    var errors = [], items = [], cache = {};
    var lines = form.elements.text.value.split(/\r?\n/);
    lines.forEach(function (raw, i) {
      if (!raw.trim()) return;
      var p = parseLine(raw);
      if (!p.code) { errors.push((i + 1) + '번째 줄: 코드가 비어 있습니다'); return; }
      var r = checkCode(type, p.code);
      if (r.error) { errors.push((i + 1) + '번째 줄 "' + p.code + '": ' + r.error); return; }
      var key = r.data;
      var drawn = cache[key];
      if (!drawn) {
        try {
          drawn = isQR ? qrSvg(r.data) : barSvg(type, r.data, showCode);
        } catch (e) {
          drawn = null;
        }
        if (!drawn) { errors.push((i + 1) + '번째 줄 "' + p.code + '": 이 형식으로 그릴 수 없습니다'); return; }
        cache[key] = drawn;
      }
      for (var c = 0; c < copies; c++) {
        items.push({ data: r.data, l1: p.l1, l2: p.l2, svg: drawn.svg, vw: drawn.vw, vh: drawn.vh, showCode: showCode });
      }
    });

    if (!items.length) {
      setStatus(errors.length ? errors.slice(0, 8) : '코드를 한 줄에 하나씩 넣으면 라벨이 그려집니다.', !!errors.length);
      return;
    }
    if (items.length > MAX_LABELS) {
      setStatus('라벨이 ' + items.length.toLocaleString('ko-KR') + '장입니다. 한 번에 ' + MAX_LABELS.toLocaleString('ko-KR') + '장까지 만들 수 있으니 나눠서 인쇄하세요.', true);
      return;
    }

    /* 막대가 너무 가는지 — 가장 긴 코드 기준 */
    var thinnest = Infinity;
    items.forEach(function (it) { thinnest = Math.min(thinnest, moduleMM(it, L, isQR)); });

    var skip = (start - 1) % L.perPage;
    var slots = skip + items.length;
    var pageCount = Math.ceil(slots / L.perPage);
    for (var pg = 0; pg < pageCount; pg++) {
      var page = document.createElement('div');
      page.className = 'ls-page';
      for (var s = 0; s < L.perPage; s++) {
        var idx = pg * L.perPage + s - skip;
        var item = idx >= 0 && idx < items.length ? items[idx] : null;
        var col = s % L.cols, row = Math.floor(s / L.cols);
        var lab = makeLabel(item, L, isQR, outline);
        lab.style.left = (L.left + col * (L.w + L.gx)) + 'mm';
        lab.style.top = (L.top + row * (L.h + L.gy)) + 'mm';
        if (!item) lab.classList.add('ls-empty');
        page.appendChild(lab);
      }
      pages.push(page);
    }

    /* 미리보기: 같은 페이지를 화면 폭에 맞게 축소 */
    var avail = Math.max(200, preview.clientWidth || 600);
    var pagePx = PAGE_W * 96 / 25.4;
    var scale = Math.min(1, (avail - 2) / pagePx);
    pages.forEach(function (page, i) {
      var holder = document.createElement('div');
      holder.className = 'ls-page-holder';
      holder.style.width = (pagePx * scale) + 'px';
      holder.style.height = (PAGE_H * 96 / 25.4 * scale) + 'px';
      var clone = page.cloneNode(true);
      clone.style.transform = 'scale(' + scale + ')';
      holder.appendChild(clone);
      var cap = document.createElement('p');
      cap.className = 'ls-page-cap';
      cap.textContent = (i + 1) + ' / ' + pages.length + '쪽';
      preview.appendChild(holder);
      preview.appendChild(cap);
    });

    metaEl.textContent = '코드 ' + (items.length / copies).toLocaleString('ko-KR') + '개 · 라벨 ' +
      items.length.toLocaleString('ko-KR') + '장 · A4 ' + pageCount + '쪽 (' + L.cols + '×' + L.rows + ', ' + L.w + '×' + L.h + 'mm)';

    var notes = [];
    if (errors.length) {
      notes.push('아래 줄은 빼고 그렸습니다.');
      notes = notes.concat(errors.slice(0, 8));
      if (errors.length > 8) notes.push('그 밖에 ' + (errors.length - 8) + '줄');
    }
    if (thinnest < MIN_MODULE_MM) {
      notes.push('가장 얇은 막대가 약 ' + thinnest.toFixed(2) + 'mm입니다. 0.2mm보다 가늘면 프린터·스캐너에 따라 못 읽을 수 있습니다. 더 큰 칸의 라벨지를 쓰거나 코드를 짧게 하세요.');
    }
    if (skip) notes.push('첫 쪽은 ' + start + '번째 칸부터 채웠습니다.');
    if (notes.length) setStatus(notes, errors.length > 0 || thinnest < MIN_MODULE_MM);
    else setStatus('', false);
    btnPrint.disabled = false;
  }

  /* ── 인쇄 ──────────────────────────────────────────────────────── */
  var pageStyle = null;
  function cleanupPrint() {
    document.body.classList.remove('ls-printing');
    printArea.textContent = '';
    if (pageStyle) { pageStyle.remove(); pageStyle = null; }
  }

  btnPrint.addEventListener('click', function () {
    if (!pages.length) return;
    cleanupPrint();
    pages.forEach(function (p) { printArea.appendChild(p.cloneNode(true)); });
    /* 인쇄 영역을 body 바로 아래로 옮긴다. 다른 요소는 CSS 로 전부 숨긴다. */
    if (printArea.parentNode !== document.body) document.body.appendChild(printArea);
    pageStyle = document.createElement('style');
    pageStyle.textContent = '@page { size: A4 portrait; margin: 0; }';
    document.head.appendChild(pageStyle);
    document.body.classList.add('ls-printing');
    window.print();
  });
  window.addEventListener('afterprint', cleanupPrint);

  /* ── 이벤트 ────────────────────────────────────────────────────── */
  var timer = null;
  function schedule() {
    /* 라벨이 수백 장이면 그리기가 수십 ms 걸려서, 입력 중에는 잠깐 모아서 그린다 */
    clearTimeout(timer);
    timer = setTimeout(render, 120);
  }

  form.addEventListener('submit', function (e) { e.preventDefault(); render(); });
  form.addEventListener('input', function (e) {
    var n = e.target.name;
    if (n === 'sheet') fillSheetFields(e.target.value);
    else if (['cols', 'rows', 'w', 'h', 'gx', 'gy'].indexOf(n) >= 0) form.elements.sheet.value = 'custom';
    schedule();
  });
  form.addEventListener('change', function (e) {
    if (e.target.name === 'sheet') { fillSheetFields(e.target.value); render(); }
  });
  form.addEventListener('reset', function () {
    setTimeout(function () { fillSheetFields(form.elements.sheet.value); render(); }, 0);
  });
  var lastW = 0;
  window.addEventListener('resize', function () {
    var w = preview.clientWidth;
    if (w && Math.abs(w - lastW) > 40) { lastW = w; schedule(); }
  });

  fillSheetFields(form.elements.sheet.value);
  lastW = preview.clientWidth;
  render();
})();
