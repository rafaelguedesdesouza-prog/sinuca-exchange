// Dinheiro sempre em centavos (inteiro). Aqui só formatação e leitura de entrada do usuário.

export function brl(cents, { sign = false } = {}) {
  const n = Number(cents || 0);
  const abs = Math.abs(n);
  const s = (abs / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n < 0) return `− R$ ${s}`;
  return (sign && n > 0 ? '+ ' : '') + `R$ ${s}`;
}

// Aceita "1.000", "1000", "1.000,50", "1000.50", "R$ 1.000,00". Devolve centavos ou null.
export function parseBRL(input) {
  if (input == null) return null;
  let s = String(input).trim().replace(/^R\$\s*/i, '').replace(/\s/g, '');
  if (!s) return null;
  if (/,\d{1,2}$/.test(s)) {            // vírgula decimal → remove pontos de milhar
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/\.\d{1,2}$/.test(s) && !/\.\d{3}(\.|$)/.test(s)) {
    s = s.replace(/,/g, '');             // ponto decimal (estilo 1000.50)
  } else {
    s = s.replace(/[.,]/g, '');          // só milhares
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}

// Odd decimal equivalente para quem arrisca `risk` e ganha `win`.
export function odd(riskCents, winCents) {
  if (!riskCents) return '-';
  return ((Number(riskCents) + Number(winCents)) / Number(riskCents)).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtDate(d) {
  if (!d) return '';
  const dt = new Date(d);
  return dt.toLocaleString('pt-BR', { timeZone: 'America/Bahia', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function fmtTime(d) {
  if (!d) return '';
  return new Date(d).toLocaleTimeString('pt-BR', { timeZone: 'America/Bahia', hour: '2-digit', minute: '2-digit' });
}

export function fmtDay(d) {
  if (!d) return '';
  const dt = new Date(d);
  const today = new Date();
  const fmt = (x) => x.toLocaleDateString('pt-BR', { timeZone: 'America/Bahia' });
  if (fmt(dt) === fmt(today)) return 'Hoje';
  const tomorrow = new Date(today.getTime() + 86400000);
  if (fmt(dt) === fmt(tomorrow)) return 'Amanhã';
  return dt.toLocaleDateString('pt-BR', { timeZone: 'America/Bahia', weekday: 'short', day: '2-digit', month: '2-digit' });
}
