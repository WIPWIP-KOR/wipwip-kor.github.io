/* 바코드·QR 코드 생성기
 *
 * 다른 계산기와 달리 data/*.yaml 의 기준값을 쓰지 않는다. 그래서 유효기간도 없다.
 * 그리는 일은 저장소에 함께 넣은 두 라이브러리가 한다 (외부 CDN 없음).
 *
 *   QR      — assets/js/vendor/qrcode-generator.js  (Kazuhiko Arase, MIT)
 *   1차원   — assets/js/vendor/jsbarcode.all.min.js (Johan Lindell, MIT)
 *
 * 이 파일이 하는 일은 입력 검증, 체크 숫자 계산, SVG·PNG 출력이다.
 *
 * - QR 은 라이브러리의 HTML 출력 대신 칸 배열(isDark)을 받아 SVG 와 캔버스를
 *   직접 그린다. 색·여백을 칸 단위로 정확히 맞추려고 그렇게 했다.
 * - 한글 QR: qrcode-generator 의 기본 문자열 변환은 한 글자를 1바이트로
 *   자른다. UTF-8 변환 함수로 바꿔 끼우지 않으면 한글이 깨진 QR 이 나온다.
 * - EAN·UPC·ITF 체크 숫자는 JsBarcode 도 붙여 주지만, 사용자가 숫자를 다
 *   넣었는데 마지막 자리가 틀린 경우 "왜 안 되는지"를 알려 주려고 여기서도
 *   계산한다.
 * - 입력 내용은 어디로도 보내지 않는다. analytics.js 는 초기화 버튼만 센다.
 */
(function () {
  'use strict';

  var form = document.getElementById('calc-form');
  var preview = document.getElementById('bc-preview');
  if (!form || !preview) return;
  if (typeof window.qrcode !== 'function' || typeof window.JsBarcode !== 'function') {
    preview.textContent = '생성기 스크립트를 불러오지 못했습니다. 페이지를 새로 고쳐 보세요.';
    return;
  }

  /* 한글이 깨지지 않게 UTF-8 로 바꾼다 (위 주석 참고) */
  window.qrcode.stringToBytes = window.qrcode.stringToBytesFuncs['UTF-8'];

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var el = function (id) { return document.getElementById(id); };
  var status = el('bc-status');
  var meta = el('bc-meta');
  var btnPng = el('bc-png');
  var btnSvg = el('bc-svg');

  /* 형식별 기본값과 안내. digits 는 체크 숫자를 뺀 자릿수. */
  var TYPES = {
    qr: {
      label: 'QR 코드', sample: 'https://wipwip-kor.github.io/', scale: 8, margin: 4,
      hint: '텍스트, 웹 주소, 전화번호 등 무엇이든 넣을 수 있습니다. 한글도 됩니다.',
      marginHint: 'QR 표준은 사방 4칸 이상의 빈 여백을 요구합니다.'
    },
    CODE128: {
      label: 'Code 128', sample: 'WIPWIP-2026', scale: 2, margin: 10,
      hint: '영문, 숫자, 기호(키보드에 있는 ASCII 문자)를 넣을 수 있습니다. 한글은 들어가지 않습니다.',
      marginHint: '양옆에 10칸 이상 비워 두는 것이 표준입니다.'
    },
    EAN13: {
      label: 'EAN-13', sample: '123456789012', scale: 2, margin: 11, digits: 12,
      hint: '숫자 12자리를 넣으면 13번째 체크 숫자를 자동으로 붙입니다. 13자리를 넣으면 체크 숫자를 검사합니다.',
      marginHint: 'EAN·UPC는 왼쪽 11칸, 오른쪽 7칸 이상이 표준입니다. 여기서는 양쪽에 같은 값을 씁니다.'
    },
    EAN8: {
      label: 'EAN-8', sample: '1234567', scale: 2, margin: 7, digits: 7,
      hint: '숫자 7자리를 넣으면 8번째 체크 숫자를 자동으로 붙입니다.',
      marginHint: 'EAN-8은 양쪽 7칸 이상이 표준입니다.'
    },
    UPC: {
      label: 'UPC-A', sample: '12345678901', scale: 2, margin: 9, digits: 11,
      hint: '숫자 11자리를 넣으면 12번째 체크 숫자를 자동으로 붙입니다.',
      marginHint: 'UPC-A는 양쪽 9칸 이상이 표준입니다.'
    },
    CODE39: {
      label: 'Code 39', sample: 'WIPWIP-01', scale: 2, margin: 10,
      hint: '영문 대문자, 숫자, 공백과 - . $ / + % 기호만 들어갑니다. 소문자는 대문자로 바꿉니다.',
      marginHint: '양옆에 10칸 이상 비워 두는 것이 표준입니다.'
    },
    ITF14: {
      label: 'ITF-14', sample: '1234567890123', scale: 3, margin: 10, digits: 13,
      hint: '숫자 13자리를 넣으면 14번째 체크 숫자를 자동으로 붙입니다. 낱개 상품이 아니라 박스 단위 물류용입니다.',
      marginHint: 'ITF-14는 양쪽 10칸 이상이 표준입니다.'
    }
  };

  /* 형식을 바꿔도 형식마다 입력한 내용을 따로 기억한다 */
  var texts = {};
  var current = null;   /* 마지막으로 그린 결과 — 다운로드에 쓴다 */

  /* GS1 체크 숫자: 오른쪽 끝 자리부터 3, 1, 3, 1 … 을 곱해 더한 뒤 10의 배수까지 모자란 값.
     EAN-13·EAN-8·UPC-A·ITF-14 가 모두 같은 규칙이다. */
  function gs1Check(body) {
    var sum = 0;
    for (var i = body.length - 1, w = 3; i >= 0; i--, w = 4 - w) {
      sum += (+body.charAt(i)) * w;
    }
    return (10 - (sum % 10)) % 10;
  }

  function val(id) { return form.elements[id] ? form.elements[id].value : ''; }
  function intVal(id, min, max, fallback) {
    var n = parseInt(val(id), 10);
    if (isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  function qrMode() {
    var r = form.querySelector('input[name="qrmode"]:checked');
    return r ? r.value : 'text';
  }

  /* Wi-Fi 접속 QR. 안드로이드·iOS 카메라가 읽는 사실상 표준 형식이다.
     \ ; , : " 는 앞에 \ 를 붙여 이스케이프한다. */
  function wifiPayload() {
    var esc = function (s) { return String(s).replace(/([\\;,:"])/g, '\\$1'); };
    var ssid = val('ssid');
    if (!ssid) return { error: '네트워크 이름(SSID)을 넣어 주세요.' };
    var sec = val('sec');
    var out = 'WIFI:T:' + sec + ';S:' + esc(ssid) + ';';
    if (sec !== 'nopass') {
      if (!val('pass')) return { error: '비밀번호를 넣어 주세요. 비밀번호가 없는 네트워크면 보안 방식을 "비밀번호 없음"으로 고르세요.' };
      out += 'P:' + esc(val('pass')) + ';';
    }
    if (el('bc-hidden').checked) out += 'H:true;';
    return { data: out + ';' };
  }

  /* 1차원 바코드 입력 검증. { data, note } 또는 { error } */
  function check1D(type, raw) {
    var t = TYPES[type];
    if (t.digits) {
      var d = raw.replace(/[\s-]/g, '');
      if (!d) return { empty: true };
      if (!/^[0-9]+$/.test(d)) return { error: t.label + '에는 숫자만 넣을 수 있습니다.' };
      if (d.length === t.digits) {
        var c = gs1Check(d);
        return { data: d + c, note: '체크 숫자(마지막 자리 ' + c + ')를 자동으로 붙였습니다.' };
      }
      if (d.length === t.digits + 1) {
        var want = gs1Check(d.slice(0, -1));
        if (+d.charAt(d.length - 1) !== want) {
          return { error: '마지막 자리가 체크 숫자와 맞지 않습니다. 앞 ' + t.digits + '자리로 계산한 체크 숫자는 ' + want + '입니다. 숫자를 잘못 옮겨 적었는지 확인하세요.' };
        }
        return { data: d, note: '체크 숫자가 맞습니다.' };
      }
      return { error: t.label + ' 번호는 숫자 ' + t.digits + '자리(체크 숫자 자동) 또는 ' + (t.digits + 1) + '자리여야 합니다. 지금 ' + d.length + '자리입니다.' };
    }
    if (!raw) return { empty: true };
    if (type === 'CODE128') {
      if (!/^[\x20-\x7E]+$/.test(raw)) return { error: 'Code 128에는 영문, 숫자, 키보드 기호만 들어갑니다. 한글이나 줄바꿈은 QR 코드를 쓰세요.' };
      return { data: raw };
    }
    if (type === 'CODE39') {
      var u = raw.toUpperCase();
      if (!/^[0-9A-Z\-. $\/+%]+$/.test(u)) return { error: 'Code 39에는 영문, 숫자, 공백과 - . $ / + % 만 들어갑니다.' };
      return { data: u, note: u !== raw ? '소문자를 대문자로 바꿔 그렸습니다.' : '' };
    }
    return { error: '알 수 없는 형식입니다.' };
  }

  /* 색 대비. 스캐너는 어두운 코드 + 밝은 배경을 전제로 한다. */
  function lum(hex) {
    var n = parseInt(hex.slice(1), 16);
    var ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }
  function colorWarning(fg, bg) {
    var lf = lum(fg), lb = lum(bg);
    if (lf > lb) return '코드가 배경보다 밝습니다. 반전된 코드는 못 읽는 스캐너가 많습니다.';
    if ((lb + 0.05) / (lf + 0.05) < 3) return '코드와 배경 색 차이가 작아 스캐너가 못 읽을 수 있습니다.';
    return '';
  }

  /* ── QR ─────────────────────────────────────────────────────────── */
  function makeQR(data, ecl) {
    var qr = window.qrcode(0, ecl);   /* 0 = 내용에 맞춰 버전 자동 */
    qr.addData(data, 'Byte');
    qr.make();
    return qr;
  }

  function qrSvg(qr, scale, margin, fg, bg) {
    var n = qr.getModuleCount();
    var size = n + margin * 2;
    var d = '';
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (qr.isDark(r, c)) d += 'M' + (c + margin) + ' ' + (r + margin) + 'h1v1h-1z';
      }
    }
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', size * scale);
    svg.setAttribute('height', size * scale);
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('shape-rendering', 'crispEdges');
    var rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('width', size);
    rect.setAttribute('height', size);
    rect.setAttribute('fill', bg);
    var path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', fg);
    svg.appendChild(rect);
    svg.appendChild(path);
    return svg;
  }

  function qrCanvas(qr, scale, margin, fg, bg) {
    var n = qr.getModuleCount();
    var px = (n + margin * 2) * scale;
    var cv = document.createElement('canvas');
    cv.width = px; cv.height = px;
    var g = cv.getContext('2d');
    g.fillStyle = bg; g.fillRect(0, 0, px, px);
    g.fillStyle = fg;
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (qr.isDark(r, c)) g.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
      }
    }
    return cv;
  }

  /* ── 1차원 ──────────────────────────────────────────────────────── */
  function barOptions(type, s) {
    return {
      format: type,
      width: s.scale,
      height: s.height,
      margin: s.margin * s.scale,
      displayValue: s.showText,
      fontSize: Math.max(10, s.scale * 10),
      textMargin: s.scale,
      font: 'monospace',
      lineColor: s.fg,
      background: s.bg,
      valid: function () {}   /* 잘못된 입력이면 예외 대신 조용히 실패하게 */
    };
  }

  function drawBar(target, type, data, s) {
    var ok = true;
    var opts = barOptions(type, s);
    opts.valid = function (v) { ok = v; };
    window.JsBarcode(target, data, opts);
    return ok;
  }

  /* ── 화면 ───────────────────────────────────────────────────────── */
  function show(id, on) { var x = el(id); if (x) x.hidden = !on; }

  function setStatus(msg, warn) {
    status.textContent = msg || '';
    status.hidden = !msg;
    status.classList.toggle('calc-note-good', !warn);
  }

  function clearResult() {
    preview.textContent = '';
    meta.textContent = '';
    current = null;
    btnPng.disabled = true;
    btnSvg.disabled = true;
  }

  function syncFields() {
    var type = val('type');
    var isQR = type === 'qr';
    var wifi = isQR && qrMode() === 'wifi';
    show('bc-qr-mode-row', isQR);
    show('bc-text-row', !wifi);
    show('bc-wifi', wifi);
    show('bc-pass-row', val('sec') !== 'nopass');
    show('bc-ecl-row', isQR);
    show('bc-height-row', !isQR);
    show('bc-showtext-row', !isQR);
    el('bc-type-hint').textContent = TYPES[type].hint;
    el('bc-margin-hint').textContent = TYPES[type].marginHint;
    el('bc-scale-label').textContent = isQR ? '한 칸 크기' : '가장 얇은 막대 폭';
    el('bc-scale-hint').textContent = isQR
      ? 'QR의 작은 사각형 한 칸이 몇 픽셀인지입니다. 이미지 크기가 이 값에 비례합니다.'
      : '가장 얇은 막대 하나가 몇 픽셀인지입니다. 이미지 폭이 이 값에 비례합니다.';
    var textEl = el('bc-text');
    textEl.rows = isQR ? 3 : 1;
    textEl.inputMode = TYPES[type].digits ? 'numeric' : 'text';
  }

  function settings() {
    var type = val('type');
    return {
      type: type,
      scale: intVal('scale', 1, 20, TYPES[type].scale),
      margin: intVal('margin', 0, 40, TYPES[type].margin),
      height: intVal('height', 10, 400, 80),
      fg: val('fg') || '#000000',
      bg: val('bg') || '#ffffff',
      ecl: val('ecl') || 'M',
      showText: el('bc-showtext').checked
    };
  }

  function render() {
    syncFields();
    var s = settings();
    var cw = colorWarning(s.fg, s.bg);
    var hint = el('bc-color-hint');
    hint.textContent = cw || '스캐너는 밝은 배경 위의 어두운 코드를 가장 잘 읽습니다.';
    hint.classList.toggle('calc-hint-warn', !!cw);

    clearResult();

    if (s.type === 'qr') {
      var payload;
      if (qrMode() === 'wifi') {
        payload = wifiPayload();
        if (payload.error) { setStatus(payload.error, true); return; }
      } else {
        var t = val('text');
        if (!t) { setStatus('내용을 넣으면 코드가 그려집니다.', false); return; }
        payload = { data: t };
      }
      var qr;
      try {
        qr = makeQR(payload.data, s.ecl);
      } catch (e) {
        setStatus('내용이 QR 한 개에 담을 수 있는 양을 넘었습니다. 오류 복원 수준을 낮추거나 내용을 줄이세요.', true);
        return;
      }
      setStatus('', false);
      var svg = qrSvg(qr, s.scale, s.margin, s.fg, s.bg);
      preview.appendChild(svg);
      var n = qr.getModuleCount();
      var px = (n + s.margin * 2) * s.scale;
      var bytes = window.qrcode.stringToBytes(payload.data).length;
      meta.textContent = '버전 ' + ((n - 17) / 4) + ' (' + n + '×' + n + '칸) · 오류 복원 ' + s.ecl +
        ' · 데이터 ' + bytes.toLocaleString('ko-KR') + '바이트 · 이미지 ' + px + '×' + px + 'px';
      current = { kind: 'qr', qr: qr, s: s, name: 'qr-code' };
    } else {
      var r = check1D(s.type, val('text').trim());
      if (r.empty) { setStatus('내용을 넣으면 코드가 그려집니다.', false); return; }
      if (r.error) { setStatus(r.error, true); return; }
      var svgBar = document.createElementNS(SVG_NS, 'svg');
      preview.appendChild(svgBar);
      if (!drawBar(svgBar, s.type, r.data, s)) {
        clearResult();
        setStatus('이 형식으로 그릴 수 없는 내용입니다.', true);
        return;
      }
      setStatus(r.note || '', false);
      var w = svgBar.getAttribute('width') || '';
      var h = svgBar.getAttribute('height') || '';
      meta.textContent = TYPES[s.type].label + ' · ' + r.data +
        (w && h ? ' · 이미지 ' + parseInt(w, 10) + '×' + parseInt(h, 10) + 'px' : '');
      var safe = r.data.replace(/[^0-9A-Za-z_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'barcode';
      current = { kind: 'bar', data: r.data, s: s, name: s.type.toLowerCase() + '-' + safe };
    }
    btnPng.disabled = false;
    btnSvg.disabled = false;
  }

  /* ── 다운로드 ───────────────────────────────────────────────────── */
  function save(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  btnSvg.addEventListener('click', function () {
    var svg = preview.querySelector('svg');
    if (!current || !svg) return;
    /* JsBarcode 가 xmlns 를 일반 속성으로도 넣어 두어서, 그대로 직렬화하면 xmlns 가
       두 번 찍혀 XML 오류가 되는 브라우저가 있다. 일반 속성을 지우면 네임스페이스에서
       한 번만 나온다. */
    var copy = svg.cloneNode(true);
    copy.removeAttribute('xmlns');
    var xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(copy);
    save(new Blob([xml], { type: 'image/svg+xml' }), current.name + '.svg');
  });

  btnPng.addEventListener('click', function () {
    if (!current) return;
    var cv;
    if (current.kind === 'qr') {
      cv = qrCanvas(current.qr, current.s.scale, current.s.margin, current.s.fg, current.s.bg);
    } else {
      cv = document.createElement('canvas');
      if (!drawBar(cv, current.s.type, current.data, current.s)) return;
    }
    var name = current.name + '.png';
    if (cv.toBlob) {
      cv.toBlob(function (b) { if (b) save(b, name); }, 'image/png');
    }
  });

  /* ── 이벤트 ─────────────────────────────────────────────────────── */
  /* 글자 하나 칠 때마다 바로 다시 그린다. 그리기는 1ms 안팎이라 지연을 두지 않는다. */
  form.addEventListener('submit', function (e) { e.preventDefault(); render(); });
  form.addEventListener('input', function (e) {
    if (e.target && e.target.id === 'bc-text') texts[val('type')] = val('text');
    render();
  });
  form.addEventListener('change', function (e) {
    /* 형식 버튼(name="type" 라디오)을 바꾸면 그 형식의 예시·기본 크기·여백으로 바꾼다 */
    if (e.target && e.target.name === 'type') {
      var type = val('type');
      var t = TYPES[type];
      el('bc-text').value = Object.prototype.hasOwnProperty.call(texts, type) ? texts[type] : t.sample;
      form.elements.scale.value = t.scale;
      form.elements.margin.value = t.margin;
    }
    render();
  });
  form.addEventListener('reset', function () {
    texts = {};
    /* reset 이벤트 시점에는 아직 값이 돌아오지 않았다 */
    setTimeout(render, 0);
  });

  render();
})();
