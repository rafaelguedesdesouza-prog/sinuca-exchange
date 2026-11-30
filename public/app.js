// Comportamentos leves das páginas (sem framework). Tudo funciona sem JS; isso só deixa mais rápido.
(function () {
  'use strict';

  function parseBRL(s) {
    s = String(s || '').trim().replace(/^R\$\s*/i, '').replace(/\s/g, '');
    if (!s) return null;
    if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else if (/\.\d{1,2}$/.test(s) && !/\.\d{3}(\.|$)/.test(s)) s = s.replace(/,/g, '');
    else s = s.replace(/[.,]/g, '');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    return Math.round(Number(s) * 100);
  }
  function brl(c, sign) {
    var n = Number(c || 0), a = Math.abs(n);
    var s = (a / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (n < 0 ? '− ' : (sign && n > 0 ? '+ ' : '')) + 'R$ ' + s;
  }
  function fmtInput(c) { return (c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 2 }); }

  // ---- abrir/fechar formulário "Pegar" em cada oferta ----
  document.querySelectorAll('[data-take]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var form = document.getElementById('take-' + btn.getAttribute('data-take'));
      if (!form) return;
      var open = form.classList.toggle('open');
      if (open) { var inp = form.querySelector('input[name=valor]'); if (inp) { inp.focus(); inp.select(); } }
    });
  });
  // prévia do que ganha ao pegar
  document.querySelectorAll('.take-form').forEach(function (form) {
    var inp = form.querySelector('input[name=valor]');
    var out = form.querySelector('[data-win]');
    var stake = Number(form.getAttribute('data-stake')), win = Number(form.getAttribute('data-win-cents')), rem = Number(form.getAttribute('data-remaining'));
    if (!inp || !out) return;
    function upd() {
      var risk = parseBRL(inp.value);
      if (risk == null) { out.textContent = ''; return; }
      var makerRisk = Math.round(risk * stake / win);
      if (makerRisk > rem) { makerRisk = rem; risk = Math.ceil(rem * win / stake); }
      out.textContent = 'você bota ' + brl(risk) + ' pra ganhar ' + brl(makerRisk);
    }
    inp.addEventListener('input', upd); upd();
  });

  // ---- formulário de criar oferta ----
  var of = document.getElementById('offer-form');
  if (of) {
    var boto = of.querySelector('[name=boto]'), pago = of.querySelector('[name=pago]'), vant = of.querySelector('[name=vantagem]');
    var bps = Number(of.getAttribute('data-bps')), names = { A: of.getAttribute('data-a'), B: of.getAttribute('data-b') };
    var avail = Number(of.getAttribute('data-avail'));
    function side() { var r = of.querySelector('[name=lado]:checked'); return r ? r.value : 'A'; }
    function other() { return side() === 'A' ? 'B' : 'A'; }
    function upd() {
      var s = parseBRL(boto.value) || 0, w = parseBRL(pago.value) || 0;
      var odd = s > 0 ? ((s + w) / s) : 0;
      var com = Math.floor(w * bps / 10000);
      set('odd', odd ? odd.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-');
      set('win-label', 'Se ' + names[side()] + ' ganhar');
      set('win', brl(w - com, true));
      set('win-note', 'lucro ' + brl(w) + ' − ' + (bps / 100).toLocaleString('pt-BR') + '% de comissão (' + brl(com) + ')');
      set('lose-label', 'Se ' + names[other()] + ' ganhar');
      set('lose', brl(-s));
      set('locked', brl(s));
      set('btn', 'Publicar oferta de ' + brl(s));
      var h = Number(vant.value) || 0;
      set('vant', h ? names[other()] + ' começa com +' + h + (h === 1 ? ' partida' : ' partidas') : 'Sem vantagem');
      var btn = of.querySelector('button[type=submit]');
      if (btn) btn.disabled = !(s > 0 && w > 0 && s <= avail);
      var warn = document.getElementById('o-warn');
      if (warn) warn.textContent = (s > avail) ? 'Saldo insuficiente: disponível ' + brl(avail) : '';
    }
    function set(id, v) { var el = document.getElementById('o-' + id); if (el) el.textContent = v; }
    of.querySelectorAll('[data-ratio]').forEach(function (b) {
      b.addEventListener('click', function () {
        var s = parseBRL(boto.value) || 0; var r = b.getAttribute('data-ratio');
        var w = r === '1' ? s : r === 'less' ? Math.round(s * 0.8) : Math.round(s * 1.25);
        pago.value = fmtInput(w); upd();
      });
    });
    of.querySelectorAll('[data-vant]').forEach(function (b) {
      b.addEventListener('click', function () {
        var h = Number(vant.value) || 0; h += Number(b.getAttribute('data-vant')); if (h < 0) h = 0; if (h > 10) h = 10; vant.value = h; upd();
      });
    });
    of.querySelectorAll('input').forEach(function (i) { i.addEventListener('input', upd); i.addEventListener('change', upd); });
    upd();
  }

  // ---- confirmação em ações sensíveis ----
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) { if (!window.confirm(f.getAttribute('data-confirm'))) e.preventDefault(); });
  });
})();
