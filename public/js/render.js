// ============================================================================
// render.js — DOM renderers for every panel / tab / widget.
// Exposed on window.OT_RENDER.
// ============================================================================
(function () {
  'use strict';

  const { fmtEu, fmtCur, fmtEur, fmtPct, fmtPctRaw, fmtSignedPct, fmtNum, fmtBigCur } =
    window.OT_MATH;

  // EUR conversion — used only for display hints in risk sim / payoff tooltip.
  const EUR_RATE = 0.847;
  const toEur = (usd) => usd * EUR_RATE;

  // Chart.js annotation plugin registration (safe — registers once).
  if (window.Chart && window['chartjs-plugin-annotation']) {
    try {
      Chart.register(window['chartjs-plugin-annotation']);
    } catch (_) { /* already registered */ }
  }

  function $(id) { return document.getElementById(id); }
  function kvRow(k, v, cls = '') { return `<div class="k">${k}</div><div class="v ${cls}">${v}</div>`; }
  // Verdict badge HTML. color ∈ {g,r,a,b}.
  function vbadge(label, color = 'b') {
    if (!label) return '';
    return `<span class="vbadge vbadge-${color}">${escapeHtml(label)}</span>`;
  }
  // Interpretation line spanning the full kv grid width.
  function miRow(text) {
    if (!text) return '';
    return `<div class="mi">${escapeHtml(text)}</div>`;
  }
  // Threshold-based verdict: returns {label, color}.
  // rules = [{min, max, label, color}] evaluated in order.
  function verdict(value, rules) {
    if (value == null || !isFinite(value)) return { label: '', color: 'b' };
    for (const r of rules) {
      const okMin = r.min == null || value >= r.min;
      const okMax = r.max == null || value < r.max;
      if (okMin && okMax) return { label: r.label, color: r.color };
    }
    return { label: '', color: 'b' };
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
    );
  }

  // Cached chart instances (so we can destroy before re-draw).
  const CHARTS = {
    payoff: null, price: null, rsi: null, volume: null, vol: null,
  };

  // ==========================================================================
  // Market strip (top bar) — SPX | NDX | VIX (w/ regime) | DXY | OURO | US10Y
  // ==========================================================================
  function vixRegime(vix) {
    if (vix == null) return null;
    if (vix < 15) return { cls: 'low',  label: 'LOW' };
    if (vix < 20) return { cls: 'norm', label: 'NORM' };
    if (vix < 25) return { cls: 'elev', label: 'ELEV' };
    return { cls: 'high', label: 'HIGH' };
  }
  function renderMarketStrip(quotes, timestamp) {
    const map = {
      '^GSPC':    { label: 'SPX',  digits: 2 },
      '^NDX':     { label: 'NDX',  digits: 2 },
      '^VIX':     { label: 'VIX',  digits: 2 },
      'DX-Y.NYB': { label: 'DXY',  digits: 2 },
      'GC=F':     { label: 'OURO', digits: 2 },
      '^TNX':     { label: 'US10Y', digits: 2, suffix: '%' },
    };
    const order = ['^GSPC', '^NDX', '^VIX', 'DX-Y.NYB', 'GC=F', '^TNX'];
    const html = order.map((sym) => {
      const cfg = map[sym];
      const q = quotes.find((x) => x.symbol === sym);
      if (!q || q.error || q.price == null) {
        return `<span class="tick"><span class="sym">${cfg.label}</span> <span class="px">—</span></span>`;
      }
      const up = (q.change ?? 0) >= 0;
      const chgPct = q.changePct != null
        ? `${up ? '+' : ''}${fmtEu(q.changePct, 2)}%` : '';
      const suf = cfg.suffix || '';
      let regimeHtml = '';
      if (sym === '^VIX') {
        const reg = vixRegime(q.price);
        if (reg) regimeHtml = `<span class="regime ${reg.cls}">${reg.label}</span>`;
      }
      return `<span class="tick">
        <span class="sym">${cfg.label}</span>
        <span class="px">${fmtEu(q.price, cfg.digits)}${suf}</span>
        ${chgPct ? `<span class="chg ${up ? 'up' : 'down'}">${chgPct}${up ? ' ▲' : ' ▼'}</span>` : ''}
        ${regimeHtml}
      </span>`;
    }).join('');
    $('marketStrip').innerHTML = html;
    if (timestamp && $('marketUpdated')) {
      const d = new Date(timestamp);
      $('marketUpdated').textContent = `Atualizado ${
        d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      }`;
    }
  }

  // ==========================================================================
  // Loader (4 progress dots)
  // ==========================================================================
  function setLoader(on, states) {
    const loader = $('loader');
    loader.classList.toggle('on', !!on);
    if (states) {
      const spans = $('loaderDots').querySelectorAll('span');
      states.forEach((s, i) => {
        if (!spans[i]) return;
        spans[i].classList.remove('on', 'err');
        if (s === 'ok') spans[i].classList.add('on');
        else if (s === 'err') spans[i].classList.add('err');
      });
    }
  }

  // ==========================================================================
  // Live status strip (below main inputs)
  // ==========================================================================
  function setLiveStatus({ quote, tech, macro }) {
    const root = $('liveStatus');
    const setV = (k, text, cls = '') => {
      const el = root.querySelector(`.v[data-k="${k}"]`);
      if (!el) return;
      el.className = 'v ' + cls;
      el.textContent = text;
    };

    if (quote?.price != null) {
      const up = (quote.change ?? 0) >= 0;
      setV('spot', `$${fmtEu(quote.price, 2)} (${up ? '+' : ''}${fmtEu(quote.changePct ?? 0, 2)}%)`, up ? 'up' : 'down');
    } else setV('spot', '—');

    if (quote?.atmIv != null) setV('iv', `${fmtEu(quote.atmIv, 1)}%`);
    else setV('iv', '—');

    if (quote?.ivRank != null) {
      const cls = quote.ivRank >= 50 ? 'up' : quote.ivRank <= 25 ? 'down' : '';
      setV('ivr', `${quote.ivRank}/100`, cls);
    } else setV('ivr', '—');

    if (quote?.price != null && quote?.fiftyTwoHigh != null && quote?.fiftyTwoLow != null
        && quote.fiftyTwoHigh > quote.fiftyTwoLow) {
      const pct = ((quote.price - quote.fiftyTwoLow) / (quote.fiftyTwoHigh - quote.fiftyTwoLow)) * 100;
      const cls = pct >= 80 ? 'warn' : pct <= 20 ? 'warn' : '';
      setV('pos52', `${fmtEu(pct, 0)}%`, cls);
    } else setV('pos52', '—');

    if (quote?.nextEarnings) {
      const d = quote.daysToEarnings;
      const cls = d != null && d <= 7 ? 'danger' : d != null && d <= 21 ? 'warn' : '';
      setV('earn', `${quote.nextEarnings} (${d}d)`, cls);
    } else setV('earn', '—');

    if (macro?.nextFOMC) {
      const d = macro.nextFOMC.daysUntil;
      const cls = d <= 7 ? 'danger' : d <= 14 ? 'warn' : '';
      setV('fomc', `${macro.nextFOMC.date} (${d}d)`, cls);
    } else setV('fomc', '—');

    if (tech?.trend) {
      const arrow = { uptrend: '↑', sideways: '→', downtrend: '↓' }[tech.trend] || '—';
      const cls = tech.trend === 'uptrend' ? 'up'
        : tech.trend === 'downtrend' ? 'down' : 'warn';
      setV('trend', `${arrow} ${tech.trend.toUpperCase()}`, cls);
    } else setV('trend', '—');

    if (tech?.rsi != null) {
      const r = tech.rsi;
      const cls = r >= 70 ? 'down' : r <= 30 ? 'up' : '';
      setV('rsi', `${fmtEu(r, 1)}`, cls);
    } else setV('rsi', '—');
  }

  // ==========================================================================
  // Score card + breakdown
  // ==========================================================================
  const VERDICT_NOTES = {
    GO:    'Condições favoráveis — setup alinhado com regime atual',
    OK:    'Setup aceitável — monitorar de perto',
    WATCH: 'Condições marginais — considere aguardar melhor setup',
    PASS:  'Condições desfavoráveis — evitar ou reduzir tamanho',
  };
  // More granular summaries than the 4 base verdicts — chosen by raw score.
  function dynamicVerdictLine(score) {
    if (score == null) return '';
    if (score >= 80) return 'Setup forte — condições alinhadas para executar.';
    if (score >= 70) return 'Setup sólido — monitorar earnings e macro.';
    if (score >= 60) return 'Setup aceitável — ajustar tamanho se incerto.';
    if (score >= 50) return 'Setup neutro — aguardar melhor entrada.';
    if (score >= 40) return 'Setup fraco — condições desfavoráveis.';
    return 'PASS — evitar esta operação agora.';
  }

  function renderScore({ score, verdict, summary, greeks }) {
    const card = $('scoreCard');
    card.classList.remove('green', 'yellow', 'red', 'glow-g', 'glow-a', 'glow-r');
    if (verdict) card.classList.add(verdict.color);
    // Glow class derived from raw score (finer than the 4-tier verdict).
    if (score != null) {
      if (score >= 75) card.classList.add('glow-g');
      else if (score >= 55) card.classList.add('glow-a');
      else card.classList.add('glow-r');
    }
    $('scoreVal').textContent = score != null ? score : '--';
    $('scoreVerdict').textContent = verdict ? verdict.label : '—';
    const dyn = dynamicVerdictLine(score);
    $('scoreVerdictNote').textContent = dyn || (verdict ? (VERDICT_NOTES[verdict.label] || '') : '');
    $('summary').innerHTML = summary || '';
    if (greeks) {
      const boxes = document.querySelectorAll('#miniGreek .g');
      boxes[0].querySelector('.v').textContent = fmtNum(greeks.delta, 3);
      boxes[1].querySelector('.v').textContent = fmtNum(greeks.gamma, 4);
      boxes[2].querySelector('.v').textContent = fmtNum(greeks.theta, 3);
      boxes[3].querySelector('.v').textContent = fmtNum(greeks.vega, 3);
    }
  }

  function renderScoreBreakdown(factors) {
    const el = $('scoreBreakdown');
    if (!factors || factors.length === 0) {
      el.innerHTML = '<div class="empty">Aguardando análise.</div>';
      return;
    }
    el.innerHTML = factors.map((f) => {
      const pct = Math.min(Math.abs(f.contribution) / f.max, 1) * 100;
      const sign = f.contribution >= 0 ? 'pos' : 'neg';
      const ptsText = `${f.contribution >= 0 ? '+' : ''}${f.contribution}`;
      return `<div class="row">
        <div class="label">${escapeHtml(f.label)}</div>
        <div class="pts ${sign}">${ptsText}</div>
        <div class="bar"><div class="fill ${sign}" style="width:${pct.toFixed(0)}%"></div></div>
        <div class="detail">${escapeHtml(f.detail || '')}</div>
      </div>`;
    }).join('');
  }

  // ==========================================================================
  // QUANT tab — metrics + probabilities
  // ==========================================================================
  const T = {
    breakeven: 'Preço no qual a operação empata na expiração.\nCSP: Strike - Prêmio. Sell Call: Strike + Prêmio.\nAbaixo deste nível (para CSP) você começa a perder.',
    distBE: 'Distância percentual entre o spot atual e o breakeven.\nQuanto maior, mais margem de segurança.\nVendedores preferem >5% de distância.',
    premAnn: 'Prêmio anualizado como % do strike.\nFórmula: (Prêmio/Strike) × (365/DTE) × 100.\n>20%/ano = excelente. 8-20% = bom. <8% = marginal.',
    rr: 'Reward/Risk — relação retorno máximo / risco máximo.\nPara CSPs, costuma ser baixo (0,01 a 0,10).\nO edge do vendedor está na probabilidade, não no R/R.',
    pLucro: 'Probabilidade de a opção expirar sem ser exercida (aproximação pelo delta).\nDelta 0,30 ≈ 70% de chance de lucro para o vendedor.\nNão é garantia — é uma estimativa do modelo.',
    maxP: 'Lucro máximo possível = prêmio total recebido (para vendedores).\nRealizado se o ativo expirar acima do strike (CSP) ou abaixo (CC).',
    maxL: 'Perda máxima possível na expiração.\nCSP: Strike - Prêmio (por ação) × 100 × contratos.\nSell Call naked: ilimitado (NUNCA faça isso).',
    ev: 'Expected Value — valor esperado da operação.\nEV = (prob × lucro máx) - (1-prob) × perda máx.\nEV positivo = edge matemático favorável.',
  };
  const info = (tip) => `<span class="info-icon" data-tip="${tip.replace(/\n/g, '&#10;').replace(/"/g, '&quot;')}">i</span>`;
  const lbl = (text, tip) => tip ? `${text} ${info(tip)}` : text;

  // Return-on-capital ignores leverage — premium / strike-denominated capital.
  // Annualised version scales by (365/DTE).
  function computeReturnOnCapital(m) {
    if (!isFinite(m.K) || !isFinite(m.premium) || m.K <= 0) return { roc: null, rocAnn: null };
    const roc = (m.premium / m.K) * 100;
    const rocAnn = m.dte > 0 ? roc * (365 / m.dte) : null;
    return { roc, rocAnn };
  }

  // Smart alerts — derived at render time from all available context.
  // ctx = { action, dte, ivRank, distBEPct, daysToEarnings, nextFOMC:{daysUntil},
  //         vix, score, impliedMovePct, premAnn, rsi }
  function renderAlerts(ctx) {
    const card = $('alertsCard');
    const list = $('alertsList');
    if (!card || !list) return;
    const alerts = [];
    const isSeller = String(ctx.action || '').toUpperCase().startsWith('SELL');

    // EARNINGS dentro do DTE
    if (ctx.daysToEarnings != null && ctx.daysToEarnings <= ctx.dte && ctx.daysToEarnings >= 0) {
      alerts.push({
        sev: 'red', icon: '🚨',
        msg: `Earnings em ${ctx.daysToEarnings} dias — <strong>dentro do seu DTE de ${ctx.dte}</strong>.`,
        action: 'Feche antes do earnings ou reduza tamanho em 50%.',
      });
    }
    // FOMC dentro do DTE
    if (ctx.nextFOMC && ctx.nextFOMC.daysUntil != null && ctx.nextFOMC.daysUntil <= ctx.dte) {
      alerts.push({
        sev: 'blue', icon: 'ℹ️',
        msg: `FOMC em ${ctx.nextFOMC.daysUntil} dias — evento macro no período.`,
        action: 'Considere reduzir DTE ou monitorar vol realizada próximo à reunião.',
      });
    }
    // IVR ambiente
    if (isSeller && ctx.ivRank != null) {
      if (ctx.ivRank > 65) alerts.push({
        sev: 'green', icon: '✅',
        msg: `IVR = ${Math.round(ctx.ivRank)} — <strong>IV rica</strong>, edge de venda confirmado.`,
        action: 'Condições favoráveis — manter tamanho sugerido pelo Kelly.',
      });
      else if (ctx.ivRank < 35) alerts.push({
        sev: 'amber', icon: '⚠️',
        msg: `IVR = ${Math.round(ctx.ivRank)} — prêmio abaixo da média histórica.`,
        action: 'Aguardar expansão de IV ou escolher strike com melhor prêmio anualizado.',
      });
    }
    // DTE muito curto
    if (ctx.dte != null && ctx.dte < 7) {
      alerts.push({
        sev: 'amber', icon: '⚠️',
        msg: `DTE ${ctx.dte}d — <strong>gamma explosivo</strong>, risco de swings bruscos.`,
        action: 'Reduza tamanho ou espere um novo ciclo (30-45 DTE ideal).',
      });
    }
    // Dist BE apertada
    if (ctx.distBEPct != null && Math.abs(ctx.distBEPct) < 2) {
      alerts.push({
        sev: 'red', icon: '🚨',
        msg: `Breakeven a ${fmtEu(Math.abs(ctx.distBEPct), 2)}% do spot — margem muito curta.`,
        action: 'Considere strike mais OTM para aumentar cushion.',
      });
    }
    // VIX regime
    if (ctx.vix != null) {
      if (ctx.vix > 25 && isSeller) alerts.push({
        sev: 'green', icon: '🟢',
        msg: `VIX ${fmtEu(ctx.vix, 2)} — regime elevado de volatilidade.`,
        action: 'Excelente para vendedores de prêmio — prêmios ricos, use sizing conservador.',
      });
      else if (ctx.vix < 14) alerts.push({
        sev: 'amber', icon: '⚠️',
        msg: `VIX ${fmtEu(ctx.vix, 2)} — vol baixa, prêmios magros.`,
        action: 'Difícil encontrar edge vendendo — avaliar spreads ou aguardar.',
      });
    }
    // Score ruim
    if (ctx.score != null && ctx.score < 50) {
      alerts.push({
        sev: 'red', icon: '🚨',
        msg: `Score quantitativo = ${ctx.score}/100 — <strong>setup desfavorável</strong>.`,
        action: 'Evite executar ou reduza tamanho drasticamente.',
      });
    }
    // Movimento implícito grande
    if (ctx.impliedMovePct != null && ctx.impliedMovePct > 7 && isSeller) {
      alerts.push({
        sev: 'amber', icon: '⚠️',
        msg: `Movimento implícito ±${fmtEu(ctx.impliedMovePct, 1)}% — mercado espera swing relevante.`,
        action: 'Escolher strike bem fora de ±1σ para aumentar margem.',
      });
    }

    if (alerts.length === 0) {
      card.style.display = 'none';
      list.innerHTML = '';
      return;
    }
    card.style.display = '';
    list.innerHTML = alerts.map((a) => `
      <div class="alert ${a.sev}">
        <div class="alert-icon">${a.icon}</div>
        <div>
          <div class="alert-msg">${a.msg}</div>
          <div class="alert-action">${escapeHtml(a.action)}</div>
        </div>
      </div>
    `).join('');
  }

  function renderMetrics(m) {
    const isSeller = String(m.action || '').toUpperCase().startsWith('SELL');
    const { roc, rocAnn } = computeReturnOnCapital(m);
    const distPct = (m.beVsSpotPct || 0) * 100;

    // --- Verdicts for each metric -----------------------------------------
    const vDistBE = verdict(Math.abs(distPct), [
      { min: 10, label: 'SEGURO', color: 'g' },
      { min: 5,  max: 10, label: 'OK', color: 'a' },
      { min: 2,  max: 5,  label: 'APERTADO', color: 'a' },
      { min: 0,  max: 2,  label: 'RISCO', color: 'r' },
    ]);
    const vPremAnn = verdict(m.premAnn, [
      { min: 25, label: 'EXCELENTE', color: 'g' },
      { min: 15, max: 25, label: 'BOM', color: 'a' },
      { min: 8,  max: 15, label: 'OK', color: 'b' },
      { max: 8,  label: 'BAIXO', color: 'r' },
    ]);
    const vIvr = verdict(m.ivRank, [
      { min: 70, label: 'IV RICA', color: 'g' },
      { min: 50, max: 70, label: 'IV ALTA', color: 'a' },
      { min: 30, max: 50, label: 'IV NEUTRA', color: 'b' },
      { max: 30, label: 'IV BAIXA', color: 'r' },
    ]);
    const vRoc = verdict(rocAnn, [
      { min: 30, label: 'EXCELENTE', color: 'g' },
      { min: 15, max: 30, label: 'META', color: 'a' },
      { min: 8,  max: 15, label: 'OK', color: 'b' },
      { max: 8,  label: 'BAIXO', color: 'r' },
    ]);
    const vBs = m.bsTheoretical != null && m.premium != null
      ? (m.premium > m.bsTheoretical
          ? { label: isSeller ? 'PRÊMIO RICO' : 'CARO', color: isSeller ? 'g' : 'r' }
          : { label: isSeller ? 'PRÊMIO BARATO' : 'OK', color: isSeller ? 'r' : 'g' })
      : { label: '', color: 'b' };

    // --- Interpretation strings ------------------------------------------
    const iBE  = `Ativo precisa ${isSeller ? 'ficar acima de' : 'atingir'} $${fmtEu(m.breakeven, 2)} para você ${isSeller ? 'ficar OK' : 'lucrar'}.`;
    const iDist = Math.abs(distPct) > 5 ? 'Margem confortável de segurança.' : 'Risco se o ativo se mover contra você.';
    const iPremAnn = m.premAnn > 20 ? 'Excelente retorno sobre capital bloqueado.'
      : m.premAnn > 12 ? 'Retorno acima da meta de 15%/ano.'
      : 'Abaixo da meta — considerar outro strike.';
    const iMaxW = isFinite(m.maxWin) ? (isSeller ? `Realizado se expirar ${m.action === 'SELL_PUT' ? 'acima' : 'abaixo'} de $${fmtEu(m.K, 2)}.` : 'Só realizado se o ativo se mover fortemente na direção.') : '';
    const iMaxL = isFinite(m.maxLoss) ? (isSeller ? 'Perda máxima se ativo for a zero (CSP) ou subir muito (CC).' : 'Perda máxima limitada ao prêmio pago.') : 'Perda teoricamente ilimitada — evitar.';
    const iIvr = m.ivRank > 60 ? 'IV historicamente cara — ambiente favorável para VENDER prêmio.'
      : m.ivRank < 40 ? 'IV historicamente barata — ambiente favorável para COMPRAR prêmio.'
      : 'IV em nível neutro.';
    const iRoc = rocAnn == null ? '' : `${fmtEu(rocAnn, 1)}% ao ano se você bloquear $${fmtEu(m.K * 100, 0)} como colateral.`;
    const iBs = m.bsTheoretical != null
      ? (m.premium > m.bsTheoretical
          ? 'Prêmio > BSM — opção está CARA (bom p/ vendedor).'
          : 'Prêmio < BSM — opção está BARATA (bom p/ comprador).')
      : '';

    const rows = [];
    const push = (k, v, cls, interp) => {
      rows.push(kvRow(k, v, cls));
      if (interp) rows.push(miRow(interp));
    };

    push(lbl('Ação'), m.actionLabel, '', '');
    push(lbl('Spot'), fmtCur(m.S), '', '');
    push(lbl('Strike'), fmtCur(m.K), '', '');
    push(lbl('Prêmio'), fmtCur(m.premium), '', '');
    push(lbl('Breakeven', T.breakeven), fmtCur(m.breakeven), '', iBE);
    push(lbl('Dist BE', T.distBE),
      `${fmtSignedPct(distPct)}${vbadge(vDistBE.label, vDistBE.color)}`,
      distPct >= 0 ? 'up' : 'down', iDist);
    push(lbl('DTE'), `${m.dte} dias`, '', '');
    push(lbl('IV / IV Rank'),
      `${fmtEu(m.ivPct, 1)}% / ${Math.round(m.ivRank)}${vbadge(vIvr.label, vIvr.color)}`,
      '', iIvr);
    push(lbl('Max Lucro', T.maxP), isFinite(m.maxWin) ? fmtCur(m.maxWin) : '∞', 'up', iMaxW);
    push(lbl('Max Perda', T.maxL), isFinite(m.maxLoss) ? fmtCur(-m.maxLoss) : '−∞', 'down', iMaxL);
    push(lbl('R/R', T.rr),
      isFinite(m.maxWin) && isFinite(m.maxLoss) && m.maxLoss > 0
        ? fmtEu(m.maxWin / m.maxLoss, 3) : '—', '', '');
    push(lbl('Crédito/Débito'), m.creditDebit, '', '');
    push(lbl('Prêmio Anual', T.premAnn),
      `${fmtPctRaw(m.premAnn)}${vbadge(vPremAnn.label, vPremAnn.color)}`,
      m.premAnn > 0 ? 'up' : 'down', iPremAnn);
    if (roc != null) {
      push(lbl('Retorno s/ Capital',
        'Prêmio / (Strike × 100) × 100.\nEm colateral de CSP = quanto você rende sobre o capital bloqueado até o vencimento.'),
        `${fmtEu(roc, 2)}%`, roc > 0 ? 'up' : 'down',
        `Você rende ${fmtEu(roc, 2)}% no período se a opção expirar OTM.`);
    }
    if (rocAnn != null) {
      push(lbl('Retorno Anualizado',
        'Retorno sobre capital × 365/DTE.\nPermite comparar com outras operações (meta 15%/ano).'),
        `${fmtEu(rocAnn, 1)}%${vbadge(vRoc.label, vRoc.color)}`,
        rocAnn > 15 ? 'up' : rocAnn > 8 ? '' : 'down', iRoc);
    }
    push(lbl('BS Teórico', 'Preço teórico Black-Scholes da opção.\nSe prêmio real > BS: opção está cara (favorável para vender).\nSe prêmio real < BS: opção está barata (favorável para comprar).'),
      (m.bsTheoretical != null ? fmtCur(m.bsTheoretical) : '—') + (vBs.label ? vbadge(vBs.label, vBs.color) : ''),
      m.bsTheoretical != null && m.premium > m.bsTheoretical ? 'up' : m.bsTheoretical != null ? 'down' : '',
      iBs);

    $('metricsKv').innerHTML = rows.join('');
  }

  function renderProbs(p) {
    const pLucroPct = (p.pProfit || 0) * 100;
    const vPL = verdict(pLucroPct, [
      { min: 70, label: 'ALTO', color: 'g' },
      { min: 60, max: 70, label: 'BOM', color: 'a' },
      { min: 50, max: 60, label: 'OK', color: 'b' },
      { max: 50, label: 'BAIXO', color: 'r' },
    ]);
    const vEv = p.ev >= 0
      ? { label: 'EV +', color: 'g' }
      : { label: 'EV −', color: 'r' };
    const vMove = verdict(p.impliedMovePct, [
      { max: 3, label: 'PEQUENO', color: 'g' },
      { min: 3, max: 7, label: 'MODERADO', color: 'a' },
      { min: 7, label: 'GRANDE', color: 'r' },
    ]);
    const iPL = pLucroPct > 70 ? 'Alta probabilidade histórica de expirar OTM.'
      : pLucroPct > 50 ? 'Prob moderada — monitorar de perto.'
      : 'Mais de 50% de chance de perda no modelo.';
    const iEv = p.ev >= 0
      ? `Valor esperado positivo — edge matemático favorável.`
      : 'Valor esperado negativo — rever antes de executar.';
    const iMove = `Mercado precifica um movimento de ±${fmtEu(p.impliedMovePct || 0, 2)}% até o vencimento.`;

    const rows = [];
    const push = (k, v, cls, interp) => {
      rows.push(kvRow(k, v, cls));
      if (interp) rows.push(miRow(interp));
    };

    push(lbl('P(Lucro)', T.pLucro),
      `${fmtPct(p.pProfit)}${vbadge(vPL.label, vPL.color)}`,
      p.pProfit >= 0.6 ? 'up' : p.pProfit < 0.4 ? 'down' : '', iPL);
    push(lbl('P(ITM)'), fmtPct(p.pItm), '', '');
    push(lbl('P(OTM)',
      'Out-of-the-money — quanto o strike está distante do preço atual.\nPara CSP: Strike abaixo do spot = OTM put.\nOTM maior = menos prêmio mas mais seguro.'),
      fmtPct(1 - p.pItm), '', '');
    push(lbl('Esperança (EV)', T.ev),
      `${fmtCur(p.ev)}${vbadge(vEv.label, vEv.color)}`,
      p.ev >= 0 ? 'up' : 'down', iEv);
    push(lbl('1σ move (DTE)'), `±${fmtCur(p.oneSigma)}`, '', '');
    push(lbl('Intervalo 1σ'), `${fmtCur(p.oneSigmaLo)} — ${fmtCur(p.oneSigmaHi)}`, '', '');
    push(lbl('Movimento implícito (DTE)'),
      `${fmtPctRaw(p.impliedMovePct)}${vbadge(vMove.label, vMove.color)}`,
      '', iMove);

    $('probsKv').innerHTML = rows.join('');
  }

  // ==========================================================================
  // Payoff chart (w/ annotation plugin for spot / strike / BE + current P&L)
  // ==========================================================================
  function renderPayoff({ prices, pnls, pnlsNow, breakeven, spot, strike }) {
    const ctx = document.getElementById('payoffChart').getContext('2d');

    // Helper: nearest index in `prices` to a target value.
    const idxFor = (target) => {
      if (!isFinite(target)) return null;
      let best = 0, bestDiff = Infinity;
      for (let i = 0; i < prices.length; i++) {
        const d = Math.abs(prices[i] - target);
        if (d < bestDiff) { bestDiff = d; best = i; }
      }
      return best;
    };
    const iSpot   = idxFor(spot);
    const iStrike = idxFor(strike);
    const iBE     = idxFor(breakeven);

    const maxP = Math.max(...pnls);
    const minP = Math.min(...pnls);

    const annotations = {};
    if (iSpot != null) annotations.spot = {
      type: 'line', xMin: iSpot, xMax: iSpot,
      borderColor: '#58a6ff', borderDash: [4, 4], borderWidth: 1,
      label: { display: true, content: `Spot $${fmtEu(spot, 2)}`, position: 'start',
        backgroundColor: 'rgba(88,166,255,0.9)', color: '#07101c', font: { size: 10 } },
    };
    if (iStrike != null) annotations.strike = {
      type: 'line', xMin: iStrike, xMax: iStrike,
      borderColor: '#d29922', borderDash: [4, 4], borderWidth: 1,
      label: { display: true, content: `Strike $${fmtEu(strike, 2)}`, position: 'end',
        backgroundColor: 'rgba(210,153,34,0.9)', color: '#07101c', font: { size: 10 } },
    };
    if (iBE != null) annotations.be = {
      type: 'line', xMin: iBE, xMax: iBE,
      borderColor: breakeven < spot ? '#f85149' : '#3fb950',
      borderDash: [2, 3], borderWidth: 1,
      label: { display: true, content: `BE $${fmtEu(breakeven, 2)}`, position: 'center',
        backgroundColor: breakeven < spot ? 'rgba(248,81,73,0.9)' : 'rgba(63,185,80,0.9)',
        color: '#07101c', font: { size: 10 } },
    };
    if (isFinite(maxP)) annotations.maxP = {
      type: 'line', yMin: maxP, yMax: maxP,
      borderColor: 'rgba(63,185,80,0.4)', borderDash: [1, 4], borderWidth: 1,
      label: { display: true, content: `Max ${fmtCur(maxP, 0)}`, position: 'end',
        backgroundColor: 'rgba(63,185,80,0.2)', color: '#3fb950', font: { size: 9 } },
    };
    if (isFinite(minP)) annotations.minL = {
      type: 'line', yMin: minP, yMax: minP,
      borderColor: 'rgba(248,81,73,0.4)', borderDash: [1, 4], borderWidth: 1,
      label: { display: true, content: `Min ${fmtCur(minP, 0)}`, position: 'end',
        backgroundColor: 'rgba(248,81,73,0.2)', color: '#f85149', font: { size: 9 } },
    };

    const datasets = [{
      label: 'P&L na expiração', data: pnls,
      borderColor: '#58a6ff',
      backgroundColor: 'rgba(88,166,255,0.10)',
      borderWidth: 2, pointRadius: 0, fill: true,
      segment: { borderColor: (ctx) => ctx.p1.parsed.y >= 0 ? '#3fb950' : '#f85149' },
      tension: 0,
    }];
    if (Array.isArray(pnlsNow) && pnlsNow.length === pnls.length) {
      datasets.push({
        label: 'P&L hoje',
        data: pnlsNow,
        borderColor: 'rgba(201,209,217,0.65)',
        borderWidth: 1.5, borderDash: [4, 4],
        pointRadius: 0, fill: false, tension: 0,
      });
    }

    const options = {
      responsive: true, maintainAspectRatio: false, animation: false,
      plugins: {
        legend: {
          display: true, position: 'top', align: 'end',
          labels: { color: '#7d8695', font: { size: 10 }, boxWidth: 12 },
        },
        tooltip: {
          callbacks: {
            label: (ctx) => {
              const usd = ctx.parsed.y;
              return `${ctx.dataset.label}: ${fmtCur(usd)} (€${fmtEu(toEur(usd), 2)})`;
            },
            title: (items) => `Spot: $${items[0].label}`,
          },
        },
        annotation: { annotations },
      },
      scales: {
        x: { grid: { color: '#1b232e' }, ticks: { color: '#7d8695', maxTicksLimit: 10 } },
        y: {
          grid: { color: (c) => (c.tick.value === 0 ? '#58a6ff' : '#1b232e') },
          ticks: { color: '#7d8695', callback: (v) => fmtCur(v, 0) },
        },
      },
    };
    const data = { labels: prices.map((p) => fmtEu(p, 2)), datasets };
    if (CHARTS.payoff) CHARTS.payoff.destroy();
    CHARTS.payoff = new Chart(ctx, { type: 'line', data, options });
  }

  // ==========================================================================
  // MERCADO — Price / RSI / Volume / IV-RV charts.
  // All share the same X-axis labels (`series[].date`).
  // ==========================================================================
  function destroyChart(name) {
    if (CHARTS[name]) { CHARTS[name].destroy(); CHARTS[name] = null; }
  }

  // Custom plugin — manually drawn reference lines at 30/50/70 for the RSI
  // chart. Used as a fallback even if chartjs-plugin-annotation is loaded, so
  // that the three zones are visible consistently.
  const rsiLinePlugin = {
    id: 'rsiLines',
    afterDraw(chart) {
      const { ctx, chartArea: { left, right }, scales: { y } } = chart;
      [70, 50, 30].forEach((val, i) => {
        const yPos = y.getPixelForValue(val);
        ctx.save();
        ctx.strokeStyle = i === 0 ? 'rgba(248,81,73,0.5)'
          : i === 2 ? 'rgba(63,185,80,0.5)' : 'rgba(88,166,255,0.2)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(left, yPos);
        ctx.lineTo(right, yPos);
        ctx.stroke();
        ctx.fillStyle = i === 0 ? '#f85149' : i === 2 ? '#3fb950' : '#58677a';
        ctx.font = '9px IBM Plex Mono';
        ctx.fillText(val.toString(), right - 20, yPos - 3);
        ctx.restore();
      });
    },
  };

  // -------------------------------------------------------------------------
  // MERCADO tab — 3 stacked synchronized charts (price + SMAs / RSI / volume).
  // Uses the parallel series `priceSeries`, `rsiSeries`, `volumeSeries`,
  // `smaSeries` returned by /api/technicals.
  // -------------------------------------------------------------------------
  function renderTechnicalCharts(tech, action) {
    // Prefer parallel arrays, but degrade gracefully to the combined `series`.
    const combined = tech?.series || [];
    const priceSeries = tech?.priceSeries
      || combined.map((d) => ({ date: d.date, close: d.close, high: d.close, low: d.close }));
    const rsiSeries = tech?.rsiSeries
      || combined.map((d) => ({ date: d.date, rsi: d.rsi }));
    const volumeSeries = tech?.volumeSeries
      || combined.map((d) => ({ date: d.date, volume: d.volume, isGreen: d.up }));
    const smaSeries = tech?.smaSeries
      || combined.map((d) => ({ date: d.date, sma20: d.sma20, sma50: d.sma50 }));

    if (!priceSeries.length) {
      destroyLegacyChart('priceChartInst');
      destroyLegacyChart('rsiChartInst');
      destroyLegacyChart('volChartInst');
      $('rsiInterpretation').innerHTML = '';
      return;
    }

    // Server now emits DD/MM directly; fall back to trimming a YYYY-MM-DD prefix
    // so charts also render correctly for the /api/chart timeframe loader.
    const labels = priceSeries.map((d) => {
      const raw = String(d.date || '');
      return raw.length === 10 && raw.indexOf('-') === 4 ? raw.slice(5) : raw;
    });

    // Destroy prior instances (stored on window per FIX 4 spec).
    destroyLegacyChart('priceChartInst');
    destroyLegacyChart('rsiChartInst');
    destroyLegacyChart('volChartInst');

    // ================= CHART 1 — PRICE + SMAs =================
    const priceCanvas = $('priceChartCanvas');
    if (priceCanvas) {
      window.priceChartInst = new Chart(priceCanvas.getContext('2d'), {
        type: 'line',
        data: {
          labels,
          datasets: [
            { label: 'Preço',  data: priceSeries.map((d) => d.close),
              borderColor: '#58a6ff', borderWidth: 1.5, pointRadius: 0, tension: 0.1 },
            { label: 'SMA20',  data: smaSeries.map((d) => d.sma20),
              borderColor: '#e3b341', borderWidth: 1, borderDash: [4, 2],
              pointRadius: 0, tension: 0.1, spanGaps: true },
            { label: 'SMA50',  data: smaSeries.map((d) => d.sma50),
              borderColor: '#bc8cff', borderWidth: 1, borderDash: [4, 2],
              pointRadius: 0, tension: 0.1, spanGaps: true },
          ],
        },
        options: {
          responsive: true, maintainAspectRatio: false, animation: false,
          plugins: {
            legend: {
              display: true,
              labels: { color: '#8b949e', font: { size: 10 }, boxWidth: 12 },
            },
            tooltip: {
              callbacks: { label: (c) => `${c.dataset.label}: $${fmtEu(c.parsed.y, 2)}` },
            },
          },
          scales: {
            x: { display: true,
              ticks: { maxTicksLimit: 8, color: '#58677a', font: { size: 10 } },
              grid: { color: 'rgba(255,255,255,0.03)' } },
            y: { display: true,
              ticks: { color: '#58677a', font: { size: 10 },
                callback: (v) => '$' + Number(v).toFixed(0) },
              grid: { color: 'rgba(255,255,255,0.03)' } },
          },
        },
      });
    }

    // ================= CHART 2 — RSI(14) =================
    const rsiCanvas = $('rsiChartCanvas');
    if (rsiCanvas) {
      window.rsiChartInst = new Chart(rsiCanvas.getContext('2d'), {
        type: 'line',
        plugins: [rsiLinePlugin],
        data: {
          labels,
          datasets: [{
            label: 'RSI(14)',
            data: rsiSeries.map((d) => d.rsi),
            borderColor: '#58a6ff',
            borderWidth: 1.5,
            pointRadius: 0,
            tension: 0.1,
            fill: false,
            spanGaps: true,
          }],
        },
        options: {
          responsive: true, maintainAspectRatio: false, animation: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { display: false },
            y: { min: 0, max: 100,
              ticks: { color: '#58677a', font: { size: 10 }, stepSize: 20 },
              grid: { color: 'rgba(255,255,255,0.03)' } },
          },
        },
      });
    }

    // ================= CHART 3 — VOLUME =================
    const volCanvas = $('volChartCanvas');
    if (volCanvas) {
      window.volChartInst = new Chart(volCanvas.getContext('2d'), {
        type: 'bar',
        data: {
          labels,
          datasets: [{
            label: 'Volume',
            data: volumeSeries.map((d) => d.volume),
            backgroundColor: volumeSeries.map((d) =>
              d.isGreen ? 'rgba(63,185,80,0.5)' : 'rgba(248,81,73,0.5)'),
            borderWidth: 0,
          }],
        },
        options: {
          responsive: true, maintainAspectRatio: false, animation: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { display: false },
            y: { display: false },
          },
        },
      });
    }

    // ================= RSI interpretation panel =================
    const rsiNow = rsiSeries.length
      ? [...rsiSeries].reverse().find((d) => d.rsi != null)?.rsi
      : null;
    $('rsiInterpretation').innerHTML = rsiNow != null
      ? renderRSIInterpretation(rsiNow, tech?.trend, action, tech?.bbPosition)
      : '';
  }

  // Destroys a Chart.js instance stored on window[name] if present.
  function destroyLegacyChart(name) {
    try {
      if (window[name] && typeof window[name].destroy === 'function') {
        window[name].destroy();
      }
    } catch (_) { /* ignore */ }
    window[name] = null;
  }

  // -------------------------------------------------------------------------
  // RSI interpretation — HTML block rendered below the 3 charts.
  // -------------------------------------------------------------------------
  function renderRSIInterpretation(rsi, trend, action, bbPosition) {
    const a = (action || '').toUpperCase();
    const badge = rsi < 30
      ? { text: 'SOBREVENDIDO', color: '#3fb950', bg: 'rgba(63,185,80,0.12)' }
      : rsi < 45
        ? { text: 'DEPRIMIDO', color: '#e3b341', bg: 'rgba(227,179,65,0.12)' }
        : rsi < 60
          ? { text: 'NEUTRO', color: '#8b949e', bg: 'rgba(139,148,158,0.12)' }
          : rsi < 75
            ? { text: 'ELEVADO', color: '#e3b341', bg: 'rgba(227,179,65,0.12)' }
            : { text: 'SOBRECOMPRADO', color: '#f85149', bg: 'rgba(248,81,73,0.12)' };

    const lines = [];
    if (rsi < 30) {
      lines.push(['✅', a === 'SELL_PUT' || a === 'BUY_CALL'
        ? 'FAVORÁVEL: Ativo sobrevendido — suporte técnico para CSP'
        : 'CUIDADO: Sobrevendido pode reverter rápido para CC']);
    } else if (rsi < 45) {
      lines.push(['⚠', 'Ativo em fraqueza técnica — escolha strike mais conservador para CSP']);
    } else if (rsi < 60) {
      lines.push(['ℹ', 'RSI neutro — sem edge técnico claro. Foco em IV e fundamentos.']);
    } else if (rsi < 75) {
      lines.push(['✅', a === 'SELL_PUT'
        ? 'Momento positivo apoia CSP'
        : a === 'SELL_CALL'
          ? '⚠ Ativo forte — cuidado com CC ATM'
          : 'RSI elevado — ativo em força']);
    } else {
      lines.push(['⚠', a === 'SELL_PUT'
        ? 'CUIDADO: Sobrecomprado — risco de reversão. Strike mais baixo.'
        : a === 'SELL_CALL'
          ? '✅ FAVORÁVEL: Sobrecomprado apoia venda de call'
          : 'RSI extremo — reversão possível']);
    }

    if (bbPosition != null) {
      if (bbPosition < 15)
        lines.push(['📉', 'Preço na banda inferior de Bollinger — zona de suporte']);
      else if (bbPosition > 85)
        lines.push(['📈', 'Preço na banda superior de Bollinger — zona de resistência']);
    }

    lines.push([
      trend === 'uptrend' ? '↑' : trend === 'downtrend' ? '↓' : '→',
      trend === 'uptrend' ? 'Tendência de alta: SMA20 > SMA50'
        : trend === 'downtrend' ? 'Tendência de baixa: cautela adicional para CSPs'
          : 'Tendência lateral: theta decay é o principal source de retorno',
    ]);

    const linesHtml = lines
      .map(([icon, text]) => `<div style="display:flex;gap:8px;padding:4px 0;font-size:12px;color:var(--text);border-bottom:1px solid var(--border)"><span style="flex-shrink:0;width:16px">${escapeHtml(icon)}</span><span>${escapeHtml(text)}</span></div>`)
      .join('');

    return `<div style="background:var(--bg-2);border:1px solid var(--border);border-radius:3px;padding:12px 14px;margin-bottom:12px;margin-top:12px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap">
        <span style="font-family:var(--mono);font-size:10px;font-weight:600;color:var(--text-dim);letter-spacing:.1em;text-transform:uppercase">RSI Atual</span>
        <span style="font-family:var(--mono);font-size:16px;font-weight:600;color:${badge.color}">${rsi.toFixed(1)}</span>
        <span style="font-family:var(--mono);font-size:10px;font-weight:600;padding:2px 8px;border-radius:2px;background:${badge.bg};color:${badge.color}">${badge.text}</span>
      </div>
      ${linesHtml}
      <div style="margin-top:8px;font-size:10px;color:var(--text-faint);font-family:var(--mono)">RSI&lt;30=sobrevendido(suporte CSP) · RSI&gt;70=sobrecomprado(suporte CC) · 30-70=neutro</div>
    </div>`;
  }

  // Backwards-compat alias so app.js / renderMercado still work.
  function renderTechCharts(args) {
    renderTechnicalCharts({
      series: args?.series,
      priceSeries: args?.priceSeries,
      rsiSeries: args?.rsiSeries,
      volumeSeries: args?.volumeSeries,
      smaSeries: args?.smaSeries,
      trend: args?.trend,
      bbPosition: args?.bbPosition,
    }, args?.action);
  }

  // ==========================================================================
  // IV vs Realized Vol chart (VRP)
  // ==========================================================================
  function renderVolChart({ series, rvSeries, ivPct }) {
    const ctx = $('volChart').getContext('2d');
    destroyChart('vol');
    // Prefer the explicit rvSeries payload; fall back to series[].rv21 for
    // backward compatibility with the older /api/technicals shape.
    const useRv = Array.isArray(rvSeries) && rvSeries.length
      ? rvSeries
      : (series || []).map((d) => ({ date: d.date, rv: d.rv21 }));
    if (!useRv.length) return;
    const labels = useRv.map((d) => d.date);
    const ivLine = useRv.map(() => ivPct ?? null);
    const rvLine = useRv.map((d) => d.rv);

    CHARTS.vol = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: `IV implícita (${fmtEu(ivPct ?? 0, 1)}%)`, data: ivLine,
            borderColor: '#58a6ff', borderWidth: 2, pointRadius: 0,
            fill: false, tension: 0 },
          { label: 'Vol Realizada 21d', data: rvLine,
            borderColor: '#d29922', borderWidth: 1.5, borderDash: [4, 3],
            pointRadius: 0, fill: false, tension: 0, spanGaps: true },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        plugins: {
          legend: { position: 'top', align: 'end',
            labels: { color: '#7d8695', font: { size: 10 }, boxWidth: 12 } },
          tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmtEu(c.parsed.y, 2)}%` } },
        },
        scales: {
          x: { grid: { color: '#1b232e' },
            ticks: { color: '#7d8695', font: { size: 9 },
              callback: (v, i) => {
                const d = labels[i];
                if (!d || i % 5 !== 0) return '';
                if (d.length === 10 && d.indexOf('-') === 4) {
                  const [, m, day] = d.split('-');
                  return `${day}/${m}`;
                }
                return d;
              } } },
          y: { grid: { color: '#1b232e' },
            ticks: { color: '#7d8695', font: { size: 9 }, callback: (v) => `${fmtEu(v, 0)}%` } },
        },
      },
    });

    // VRP explainer text.
    const lastRv = [...rvLine].reverse().find((v) => v != null);
    const vrp = ivPct != null && lastRv != null ? ivPct - lastRv : null;
    let txt = '<strong>VRP (Prêmio de Risco de Volatilidade)</strong> = IV − Vol Realizada<br/>';
    txt += 'VRP positivo = mercado paga mais que a volatilidade histórica justifica = EDGE para vendedores.<br/>';
    txt += 'VRP negativo = IV barata vs movimento histórico = desfavorável para venda de prêmio.<br/>';
    if (vrp != null) {
      const cls = vrp > 0 ? 'style="color:var(--green);font-weight:600;"' : 'style="color:var(--red);font-weight:600;"';
      txt += `<br/>Atual: IV ${fmtEu(ivPct, 2)}% · RV21 ${fmtEu(lastRv, 2)}% · <span ${cls}>VRP ${fmtSignedPct(vrp)}</span>`;
    }
    $('vrpBox').innerHTML = txt;
  }

  // ==========================================================================
  // RSI Interpretation (text panel)
  // ==========================================================================
  function getOptionsRsiInterpretation(rsi, action, trend, bbPosition) {
    const lines = [];
    if (rsi == null) return lines;
    const add = (cls, ic, txt) => lines.push({ cls, ic, txt });
    const a = (action || '').toUpperCase();

    if (rsi < 30) {
      add('info', 'ℹ️', `RSI SOBREVENDIDO (${fmtEu(rsi, 1)}): O ativo caiu demais rapidamente.`);
      if (a === 'SELL_PUT') add('ok', '✅', 'FAVORÁVEL para CSP: suporte técnico adicional. Reversão provável.');
      else if (a === 'SELL_CALL') add('warn', '⚠️', 'CUIDADO com CC: ativo sobrevendido pode reverter alta rapidamente.');
      else if (a === 'BUY_CALL') add('ok', '✅', 'FAVORÁVEL para Long Call: momentum de reversão possível.');
      else add('info', 'ℹ️', 'Atenção à assimetria em regiões de extremo.');
    } else if (rsi < 45) {
      add('info', 'ℹ️', `RSI DEPRIMIDO (${fmtEu(rsi, 1)}): Ativo em fraqueza mas não extremo.`);
      if (a === 'SELL_PUT') add('warn', '⚠️', 'CSP: Tendência de queda ainda ativa. Escolha strike mais baixo.');
    } else if (rsi < 60) {
      add('info', 'ℹ️', `RSI NEUTRO (${fmtEu(rsi, 1)}): Ativo em equilíbrio técnico.`);
      add('info', 'ℹ️', 'Zona de menor edge técnico. Depender mais de IV e fundamentais.');
    } else if (rsi < 75) {
      add('info', 'ℹ️', `RSI ELEVADO (${fmtEu(rsi, 1)}): Ativo em força mas não extremo.`);
      if (a === 'SELL_PUT') add('ok', '✅', 'CSP: Momento positivo apoia posição.');
      if (a === 'SELL_CALL') add('warn', '⚠️', 'CC: Ativo forte — cuidado com calls ATM/ITM.');
    } else {
      add('info', 'ℹ️', `RSI SOBRECOMPRADO (${fmtEu(rsi, 1)}): Ativo em zona de exaustão.`);
      if (a === 'SELL_PUT') add('warn', '⚠️', 'CSP: Risco de reversão após exaustão. Use strike mais conservador.');
      if (a === 'SELL_CALL') add('ok', '✅', 'CC: Ativo sobrecomprado apoia venda de call.');
      if (a === 'BUY_PUT') add('ok', '✅', 'Long Put: Candidato para reversão.');
    }

    if (bbPosition != null) {
      if (bbPosition < 10) add('info', 'ℹ️', 'Preço na Bollinger Band inferior: possível suporte e reversão.');
      else if (bbPosition > 90) add('info', 'ℹ️', 'Preço na Bollinger Band superior: possível resistência e exaustão.');
    }
    if (trend === 'uptrend')
      add('ok', '✅', 'Tendência de alta confirma: SMA20 > SMA50, preço acima das médias.');
    else if (trend === 'downtrend')
      add('warn', '⚠️', 'Tendência de baixa: cautela adicional para CSPs.');
    else if (trend)
      add('info', 'ℹ️', 'Tendência lateral: theta decay como principal fonte de retorno.');
    return lines;
  }
  function renderRsiInterp(tech, action) {
    const el = $('rsiInterp');
    if (!tech || tech.rsi == null) {
      el.innerHTML = '<div class="empty">Aguardando dados técnicos.</div>';
      return;
    }
    const lines = getOptionsRsiInterpretation(tech.rsi, action, tech.trend, tech.bbPosition);
    if (!lines.length) {
      el.innerHTML = '<div class="empty">Sem interpretação disponível.</div>';
      return;
    }
    el.innerHTML = lines.map((l) =>
      `<div class="line ${l.cls}"><span class="ic">${l.ic}</span><span>${escapeHtml(l.txt)}</span></div>`
    ).join('');
  }

  // ==========================================================================
  // Stop loss boxes
  // ==========================================================================
  function renderStopLoss({ action, strike, premium, support }) {
    const el = $('stopBoxes');
    const adviceEl = $('stopAdvice');
    const isShortPut = action === 'SELL_PUT';

    if (!strike || !premium || !isFinite(strike) || !isFinite(premium)) {
      el.innerHTML = '<div class="empty" style="grid-column:1/-1">Aguardando análise.</div>';
      adviceEl.style.display = 'none';
      return;
    }

    if (isShortPut) {
      const stdStop = strike - 2.5 * premium;
      const supportStop = support ?? null;
      const optStop = premium * 2.5;
      const bigger = supportStop != null ? Math.max(stdStop, supportStop) : stdStop;
      el.innerHTML = `
        <div class="stop-box">
          <div class="lbl">Stop padrão ativo ${info('Cálculo: Strike - (2,5 × prêmio).\nSe o ativo atingir este nível, saia sem hesitar.')}</div>
          <div class="val">$${fmtEu(stdStop, 2)}</div>
          <div class="note">2,5× o prêmio abaixo do strike</div>
        </div>
        <div class="stop-box">
          <div class="lbl">Stop no suporte ${info('Mínimo das últimas 20 sessões.\nSuporte técnico — se perder, a tese muda.')}</div>
          <div class="val">${supportStop != null ? '$' + fmtEu(supportStop, 2) : '—'}</div>
          <div class="note">Mínimo das últimas 20 sessões</div>
        </div>
        <div class="stop-box">
          <div class="lbl">Stop na opção ${info('Prêmio máximo a pagar para fechar a posição (recompra).\nRegra geral: feche se o prêmio da opção multiplicar 2-3x o recebido.')}</div>
          <div class="val">$${fmtEu(optStop, 2)}</div>
          <div class="note">Feche se opção custar este valor</div>
        </div>
        <div class="stop-box alert">
          <div class="lbl">Delta de alerta ${info('OTM virando ATM — sair imediatamente.\nDelta de 0,50 = strike virou ATM.')}</div>
          <div class="val">0,50</div>
          <div class="note">OTM virando ATM — sair imediatamente</div>
        </div>
      `;
      if (supportStop != null) {
        adviceEl.style.display = 'block';
        adviceEl.textContent = `Use o MAIOR dos dois stops: padrão ($${fmtEu(stdStop, 2)}) ou suporte ($${fmtEu(supportStop, 2)}) → sair em $${fmtEu(bigger, 2)}.`;
      } else {
        adviceEl.style.display = 'none';
      }
      return;
    }

    // For other actions — show generic stops.
    const isShortCall = action === 'SELL_CALL';
    const refLevel = isShortCall ? strike + 2.5 * premium : strike - 2.5 * premium;
    const refLabel = isShortCall ? '2,5× o prêmio acima do strike' : '2,5× o prêmio abaixo do strike';
    const optStop = premium * 2.5;
    el.innerHTML = `
      <div class="stop-box">
        <div class="lbl">Stop padrão ativo</div>
        <div class="val">$${fmtEu(refLevel, 2)}</div>
        <div class="note">${refLabel}</div>
      </div>
      <div class="stop-box">
        <div class="lbl">Stop na opção</div>
        <div class="val">$${fmtEu(optStop, 2)}</div>
        <div class="note">2,5× o prêmio original</div>
      </div>
      <div class="stop-box alert">
        <div class="lbl">Delta de alerta</div>
        <div class="val">${isShortCall ? '0,50' : '—'}</div>
        <div class="note">${isShortCall ? 'Sair se delta ≥ 0,50' : 'Sizing dita perda máxima (long)'}</div>
      </div>
      <div class="stop-box">
        <div class="lbl">Regra geral</div>
        <div class="val" style="font-size:14px;color:var(--text);">Trail</div>
        <div class="note">Ajuste o stop conforme o delta da estrutura</div>
      </div>
    `;
    adviceEl.style.display = 'none';
  }

  // ==========================================================================
  // Risk simulator table
  // ==========================================================================
  function renderRiskSim(rows, account, extra = {}) {
    const tbody = $('riskSimTbl').querySelector('tbody');
    if (!rows || rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="color:var(--text-faint);text-align:center">Aguardando análise.</td></tr>';
      $('riskSimAdvice').innerHTML = '';
      return;
    }
    const hardCap = extra.hardCap ?? 0;
    tbody.innerHTML = rows.map((r) => {
      const pnlCls = r.pnl >= 0 ? 'up' : 'down';
      const pnlEur = toEur(r.pnl);
      const pct = account > 0 ? (pnlEur / account) * 100 : 0;
      const pctTxt = `${pct >= 0 ? '+' : ''}${fmtEu(pct, 2)}%`;

      // Traffic light: green if profit, amber if modest loss (< hardCap/2),
      // red if loss exceeds hardCap/2.
      let light = '🟢';
      let lightCls = 'up';
      if (r.pnl < 0) {
        const threshold = hardCap > 0 ? hardCap / 2 : Math.abs(account) * 0.025;
        if (Math.abs(pnlEur) > threshold) { light = '🔴'; lightCls = 'down'; }
        else { light = '🟡'; lightCls = 'warn'; }
      }

      let rowCls = '';
      if (r.breakeven) rowCls = 'be';
      else if (r.strike) rowCls = 'strike';
      else if (r.pnl < 0 && pct < -5) rowCls = 'danger';

      return `<tr${rowCls ? ` class="${rowCls}"` : ''}>
        <td>${escapeHtml(r.label)}</td>
        <td>$${fmtEu(r.spot, 2)}</td>
        <td class="${pnlCls}">${fmtCur(r.pnl)}</td>
        <td class="${pnlCls}">${fmtEur(pnlEur)}</td>
        <td class="${pnlCls}">${pctTxt}</td>
        <td class="${lightCls}" style="text-align:center">${light}</td>
      </tr>`;
    }).join('');

    // Below-table stop advice. Stop convention for premium sellers: 2.5×
    // premium loss on the option = close position.
    const act = String(extra.action || '').toUpperCase();
    if (act === 'SELL_PUT' || act === 'SELL_CALL') {
      const premium = extra.premium;
      const K = extra.K;
      const contracts = extra.contracts || 1;
      const stopLossOption = 2.5 * premium;
      // Stop P&L = premium received - stop-loss price on the option
      const stopLossTotal = (premium - stopLossOption) * 100 * contracts;
      const stopPctCap = account > 0 ? (toEur(stopLossTotal) / account) * 100 : 0;
      const stopUnderlying = act === 'SELL_PUT'
        ? K - stopLossOption
        : K + stopLossOption;
      $('riskSimAdvice').innerHTML = `
        <div><strong>STOP SUGERIDO:</strong> Feche se o ativo ${act === 'SELL_PUT' ? 'cair para' : 'subir para'} $${fmtEu(stopUnderlying, 2)} (stop 2.5× prêmio na opção).</div>
        <div style="margin-top:4px">Em caso de stop: perda máxima aprox. ${fmtCur(stopLossTotal)} = ${fmtEu(stopPctCap, 2)}% do capital.</div>
        <div style="margin-top:4px;color:var(--text-3)">REGRA: Nunca deixe uma posição perder mais que 2× o prêmio recebido.</div>
      `;
    } else {
      $('riskSimAdvice').innerHTML = `<div style="color:var(--text-3)">Para compras de opção, gestão de risco = stop no P&amp;L e não deixar o theta corroer além de 50% do prêmio pago.</div>`;
    }
  }

  // ==========================================================================
  // Greeks tab
  // ==========================================================================
  function renderGreeks(g, exp) {
    const rows = [
      [lbl('Preço teórico (BSM)'), fmtCur(g.price), ''],
      [lbl('Delta (Δ)', 'Variação do preço da opção por $1 do ativo.\nTambém é prob. aproximada de expirar ITM.'), fmtNum(g.delta, 4), ''],
      [lbl('Gamma (Γ)', 'Taxa de mudança do delta por $1.\nAlto gamma = delta muda rápido.'), fmtNum(g.gamma, 5), ''],
      [lbl('Theta (Θ / dia)', 'Decaimento temporal por dia.\nPositivo p/ vendedores, negativo p/ compradores.'), fmtNum(g.theta, 4), ''],
      [lbl('Vega (V / 1% IV)', 'Sensibilidade a 1% de IV.\nNegativo p/ vendedores.'), fmtNum(g.vega, 4), ''],
      [lbl('Rho (ρ / 1% r)'), fmtNum(g.rho, 4), ''],
      ['d1', fmtNum(g.d1, 4), ''],
      ['d2', fmtNum(g.d2, 4), ''],
    ];
    $('greeksKv').innerHTML = rows.map((r) => kvRow(r[0], r[1], r[2])).join('');

    const eRows = [
      ['Δ$ (por $1 no spot)', fmtCur(exp.deltaCash), exp.deltaCash >= 0 ? 'up' : 'down'],
      ['Γ$ (por $1 no spot)', fmtCur(exp.gammaCash), ''],
      ['Θ$ / dia', fmtCur(exp.thetaCash), exp.thetaCash >= 0 ? 'up' : 'down'],
      ['V$ (por +1% IV)', fmtCur(exp.vegaCash), exp.vegaCash >= 0 ? 'up' : 'down'],
      ['Contratos', String(exp.contracts), ''],
      ['Multiplicador', '100', ''],
    ];
    $('greeksExposureKv').innerHTML = eRows.map((r) => kvRow(r[0], r[1], r[2])).join('');
  }

  // ==========================================================================
  // Scenarios
  // ==========================================================================
  // Conclusion text for a scenario row. Tailored per action so the message
  // matches the direction of the P&L (premium sellers vs buyers).
  function scenarioConclusion(r, context) {
    const { breakeven, maxLoss, strike, action } = context;
    const P = r.spot;
    const K = strike;
    if (P == null || K == null) return '';
    const nearBE = breakeven != null && Math.abs(P - breakeven) / breakeven < 0.01;

    if (action === 'SELL_PUT') {
      if (P >= K) return 'LUCRO MÁXIMO — expirou sem valor';
      if (breakeven != null && P >= breakeven) return 'LUCRO — acima do breakeven';
      if (nearBE) return 'BREAKEVEN — praticamente zero';
      if (P >= K * 0.85) return 'PERDA PARCIAL';
      return 'PERDA GRAVE — stop recomendado';
    }
    if (action === 'SELL_CALL') {
      if (P <= K) return 'LUCRO MÁXIMO — expirou sem valor';
      if (breakeven != null && P <= breakeven) return 'LUCRO — abaixo do breakeven';
      if (nearBE) return 'BREAKEVEN — praticamente zero';
      if (P <= K * 1.15) return 'PERDA PARCIAL';
      return 'PERDA GRAVE — stop recomendado';
    }
    if (action === 'BUY_PUT') {
      if (P >= K) return 'PERDA MÁXIMA — expirou sem valor';
      if (breakeven != null && P <= breakeven) return 'LUCRO — abaixo do breakeven';
      if (nearBE) return 'BREAKEVEN — zero';
      return 'PERDA PARCIAL — acima do breakeven';
    }
    if (action === 'BUY_CALL') {
      if (P <= K) return 'PERDA MÁXIMA — expirou sem valor';
      if (breakeven != null && P >= breakeven) return 'LUCRO — acima do breakeven';
      if (nearBE) return 'BREAKEVEN — zero';
      return 'PERDA PARCIAL — abaixo do breakeven';
    }
    // Fallback (shouldn't hit for our 4 single-leg actions).
    if (r.pnl > 0) return 'LUCRO';
    if (nearBE) return 'BREAKEVEN';
    if (maxLoss > 0 && -r.pnl > maxLoss * 0.5) return 'PERDA GRAVE';
    return 'PERDA PARCIAL';
  }
  function ivConclusion(r) {
    if (r.delta === 0) return 'IV atual — referência';
    if (r.delta < 0) return r.pnl >= 0 ? 'IV caiu — posição se beneficia (theta seller)' : 'IV caiu — preço opção menor, sem P&L suficiente';
    return r.pnl >= 0 ? 'IV subiu — benefício p/ compradores' : 'IV subiu — posição prejudicada';
  }
  function renderScenarios({ priceRows, ivRows, timeRows, context, range }) {
    const ctx = context || {};
    $('scenPriceTbl').querySelector('tbody').innerHTML = priceRows.map((r) => {
      const cls = r.pnl >= 0 ? 'up' : 'down';
      let rowCls = '';
      if (r.highlight) rowCls = ' class="be"';
      else if (r.isStrike) rowCls = ' class="strike"';
      else if (r.pnl < 0 && ctx.maxLoss > 0 && -r.pnl > ctx.maxLoss * 0.5) rowCls = ' class="danger"';
      const concl = scenarioConclusion(r, ctx);
      return `<tr${rowCls}>
        <td>${escapeHtml(r.label)}</td><td>${fmtCur(r.spot)}</td><td>${fmtCur(r.optPrice)}</td>
        <td class="${cls}">${fmtCur(r.pnl)}</td>
        <td class="${cls}">${fmtEu(r.pnlPct * 100, 2)}%</td>
        <td style="text-align:left;font-size:10.5px;color:var(--text-dim)">${escapeHtml(concl)}</td>
      </tr>`;
    }).join('');

    $('scenIvTbl').querySelector('tbody').innerHTML = ivRows.map((r) => {
      const cls = r.pnl >= 0 ? 'up' : 'down';
      const hl = r.highlight ? ' class="hl"' : '';
      const sign = r.delta >= 0 ? '+' : '';
      return `<tr${hl}>
        <td>${sign}${fmtEu(r.delta * 100, 0)}%</td>
        <td>${fmtEu(r.newIv * 100, 1)}%</td>
        <td>${fmtCur(r.optPrice)}</td>
        <td class="${cls}">${fmtCur(r.pnl)}</td>
        <td style="text-align:left;font-size:10.5px;color:var(--text-dim)">${escapeHtml(ivConclusion(r))}</td>
      </tr>`;
    }).join('');

    // Time decay table
    const timeBody = $('scenTimeTbl')?.querySelector('tbody');
    if (timeBody) {
      if (!timeRows || timeRows.length === 0) {
        timeBody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--text-faint)">Aguardando análise.</td></tr>';
      } else {
        const maxPrem = Math.abs(ctx.maxProfit || 0);
        timeBody.innerHTML = timeRows.map((r) => {
          const pct = maxPrem > 0 ? (r.pnl / maxPrem) * 100 : 0;
          const concl = pct >= 80 ? 'Excelente — considere fechar aqui' :
            pct >= 50 ? 'Capturou >50% do prêmio — regra 50/30 permite fechar' :
            pct >= 25 ? 'Decay em andamento — segurar' :
            'Ainda cedo para avaliar fechamento';
          return `<tr>
            <td>${escapeHtml(r.label)}</td>
            <td class="${r.pnl >= 0 ? 'up' : 'down'}">${fmtCur(r.pnl)}</td>
            <td>${fmtEu(pct, 1)}%</td>
            <td style="text-align:left;font-size:10.5px;color:var(--text-dim)">${escapeHtml(concl)}</td>
          </tr>`;
        }).join('');
      }
    }

    // Expected range header
    const rangeEl = $('expectedRange');
    const rangeCard = $('rangeCard');
    if (rangeEl && range && isFinite(range.lo) && isFinite(range.hi)) {
      const beInside = range.breakeven >= range.lo && range.breakeven <= range.hi;
      const tag = beInside
        ? '<span class="vbadge vbadge-g">DENTRO</span>'
        : '<span class="vbadge vbadge-r">FORA</span>';
      const dteTxt = range.dte ?? '—';
      rangeEl.innerHTML = `
        <strong>RANGE ESPERADO (±1σ, DTE=${dteTxt}d):</strong>
        $${fmtEu(range.lo, 2)} — $${fmtEu(range.hi, 2)}<br/>
        <span style="color:var(--text-dim)">Probabilidade de ficar dentro deste range: ~68%.</span><br/>
        <span style="color:var(--text-dim)">Seu breakeven de $${fmtEu(range.breakeven, 2)} está</span> ${tag}
      `;
      rangeCard.style.display = '';
    } else if (rangeCard) {
      rangeCard.style.display = 'none';
    }
  }

  // ==========================================================================
  // Kelly
  // ==========================================================================
  function renderKelly(k) {
    const rows = [
      [lbl('p (prob)', 'Probabilidade estimada de a operação ser lucrativa.\nDefault: 1 - delta (prob. de expirar OTM).'), fmtPct(k.pWin), ''],
      [lbl('Ganho esperado'), isFinite(k.winAmount) ? fmtEur(k.winAmount) : '∞', 'up'],
      [lbl('Perda esperada'), isFinite(k.lossAmount) ? fmtEur(k.lossAmount) : '∞', 'down'],
      [lbl('b (payoff W/L)', 'Razão entre lucro máximo e perda máxima.\nKelly: f* = (b×p - (1-p)) / b'), fmtEu(k.b, 3), ''],
      [lbl('Kelly f*', 'Kelly completo — fração teórica ideal do capital.\nAgressivo demais para uso real.'), fmtPct(k.kellyFull), ''],
      [lbl(`Kelly × fração (${k.fraction})`, 'Kelly fracionário — reduz o risco de ruína.\n25-50% do Kelly completo é comum.'), fmtPct(k.kellyFractional), ''],
      [lbl('Hard cap', 'Limite máximo absoluto de capital em risco por operação.\nDefault: 5% do capital total.'), fmtPct(k.cap), ''],
      [lbl('Fração aplicada'), fmtPct(k.applied), k.applied >= k.cap ? 'down' : ''],
      [lbl('Conta'), fmtEur(k.account), ''],
      [lbl('Capital alocado'), fmtEur(k.capital), k.applied > 0 ? 'up' : ''],
      [lbl('Contratos sugeridos'), String(k.contracts), k.contracts > 0 ? 'up' : 'down'],
      [lbl('Risco máx no trade'), fmtEur(k.totalRisk), 'down'],
    ];
    $('kellyKv').innerHTML = rows.map((r) => kvRow(r[0], r[1], r[2])).join('');
  }

  // ==========================================================================
  // News panel + aggregate sentiment
  // ==========================================================================
  function timeAgo(ts) {
    if (!ts) return '';
    const diffS = Math.floor((Date.now() - ts * 1000) / 1000);
    if (diffS < 60) return `${diffS}s atrás`;
    const m = Math.floor(diffS / 60);
    if (m < 60) return `${m}m atrás`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h atrás`;
    const d = Math.floor(h / 24);
    return `${d}d atrás`;
  }
  function truncate(s, n) {
    const str = String(s || '');
    return str.length > n ? str.slice(0, n - 1) + '…' : str;
  }
  function renderNews(symbol, items, action) {
    const list = $('newsList');
    const agg = $('newsAgg');
    if (!items || items.length === 0) {
      list.innerHTML = `<div class="empty">Sem notícias para ${escapeHtml(symbol)}.</div>`;
      agg.style.display = 'none';
      return;
    }

    // Aggregate sentiment
    let pos = 0, neu = 0, neg = 0;
    items.forEach((n) => {
      if (n.sentiment === 'positive') pos++;
      else if (n.sentiment === 'negative') neg++;
      else neu++;
    });
    const total = pos + neu + neg || 1;
    const pBull = (pos / total) * 100;
    const pNeu  = (neu / total) * 100;
    const pBear = (neg / total) * 100;
    const skew = pos - neg;
    const verdict = skew > 1 ? { cls: 'pos', label: 'BULLISH' }
      : skew < -1 ? { cls: 'neg', label: 'BEARISH' }
      : { cls: 'neu', label: 'NEUTRO' };
    const dominantPct = Math.round(Math.max(pBull, pNeu, pBear));
    const verdictText = `SENTIMENTO GERAL: ${verdict.label} — ${dominantPct}% das notícias são ${verdict.label === 'BULLISH' ? 'positivas' : verdict.label === 'BEARISH' ? 'negativas' : 'neutras'}.`;

    const a = (action || '').toUpperCase();
    let implication = 'ℹ Sentimento neutro — sem edge direcional das notícias.';
    if (verdict.cls === 'pos') {
      if (a === 'SELL_PUT' || a === 'BUY_CALL') {
        implication = '✅ Sentimento positivo confirma tese bullish.';
      } else if (a === 'SELL_CALL' || a === 'BUY_PUT') {
        implication = '⚠ Sentimento positivo contradiz tese bearish — reavalie a entrada.';
      }
    } else if (verdict.cls === 'neg') {
      if (a === 'SELL_PUT' || a === 'BUY_CALL') {
        implication = '⚠ Sentimento negativo contradiz tese bullish — risco de continuação da queda.';
      } else if (a === 'SELL_CALL' || a === 'BUY_PUT') {
        implication = '✅ Sentimento negativo confirma tese bearish.';
      }
    }

    agg.style.display = 'flex';
    agg.innerHTML = `
      <div class="counts">
        <span class="vbadge vbadge-g">${pos} BULLISH</span>
        <span class="vbadge vbadge-b">${neu} NEUTRO</span>
        <span class="vbadge vbadge-r">${neg} BEARISH</span>
      </div>
      <div class="sentiment-bar">
        <div class="sb-bull" style="width:${pBull}%"></div>
        <div class="sb-neut" style="width:${pNeu}%"></div>
        <div class="sb-bear" style="width:${pBear}%"></div>
      </div>
      <div class="verdict ${verdict.cls}" style="font-weight:600">${verdictText}</div>
      <div class="mi" style="margin-top:4px">${implication}</div>
    `;

    list.innerHTML = items.map((n) => {
      const ago = timeAgo(n.providerPublishTime);
      const sent = n.sentiment || 'neutral';
      const score = n.sentimentScore || 0;
      const scoreTxt = score !== 0
        ? `<span class="sent-score">${score > 0 ? '+' : ''}${score}</span>` : '';
      return `<a class="news-item" href="${n.link}" target="_blank" rel="noopener">
        <div class="title">
          <span class="sent-tag ${sent}">${sent.toUpperCase()}</span>
          ${escapeHtml(truncate(n.title, 80))}${scoreTxt}
        </div>
        <div class="meta">${escapeHtml(n.publisher || '')}${ago ? ' · ' + ago : ''}</div>
      </a>`;
    }).join('');
  }

  // ==========================================================================
  // AI box
  // ==========================================================================
  function setAi(text, { streaming = false } = {}) {
    const el = $('aiBox');
    const safe = escapeHtml(text).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    el.innerHTML = streaming ? `${safe}<span class="cursor"></span>` : safe;
  }

  function setStatus(msg, kind = '') {
    const el = $('statusLeft');
    el.className = kind;
    el.textContent = msg;
  }

  // ==========================================================================
  // MERCADO tab — gauges, timeline, support/resistance, earnings radar
  // ==========================================================================
  function semicircleGauge({ value, min, max, zones, valueLabel, subLabel }) {
    const W = 180, H = 100, cx = 90, cy = 90, r = 80;
    const angleFor = (v) => {
      const t = (Math.min(Math.max(v, min), max) - min) / (max - min);
      return Math.PI - t * Math.PI;
    };
    const arcPath = (a0, a1, rr) => {
      const x0 = cx + rr * Math.cos(a0);
      const y0 = cy - rr * Math.sin(a0);
      const x1 = cx + rr * Math.cos(a1);
      const y1 = cy - rr * Math.sin(a1);
      const large = Math.abs(a1 - a0) > Math.PI ? 1 : 0;
      return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${rr} ${rr} 0 ${large} 0 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
    };
    const tickAngle = angleFor(value);
    const nx = cx + (r - 10) * Math.cos(tickAngle);
    const ny = cy - (r - 10) * Math.sin(tickAngle);
    const zoneArcs = zones.map((z) => {
      const a0 = angleFor(z.from);
      const a1 = angleFor(z.to);
      return `<path d="${arcPath(a0, a1, r)}" stroke="${z.color}" stroke-width="14" fill="none" />`;
    }).join('');
    return `
      <div class="gauge">
        <svg viewBox="0 0 ${W} ${H}">
          ${zoneArcs}
          <line x1="${cx}" y1="${cy}" x2="${nx.toFixed(2)}" y2="${ny.toFixed(2)}"
                stroke="#c9d1d9" stroke-width="2" />
          <circle cx="${cx}" cy="${cy}" r="4" fill="#c9d1d9" />
        </svg>
        <div class="gauge-value">${valueLabel}</div>
      </div>
      <div class="gauge-label">${subLabel}</div>
    `;
  }

  function vixLabel(vix) {
    if (vix == null) return { label: 'INDISPONÍVEL', color: 'gray' };
    if (vix < 13) return { label: 'Venda prêmio: RUIM · vol muito baixa', color: 'red' };
    if (vix < 15) return { label: 'Venda prêmio: NEUTRO', color: 'yellow' };
    if (vix < 20) return { label: 'Venda prêmio: BOM', color: 'green' };
    if (vix < 25) return { label: 'Venda prêmio: IDEAL', color: 'green' };
    if (vix < 30) return { label: 'Venda prêmio: BOM · cuidado com choque', color: 'green' };
    return { label: 'Regime de pânico — PÉSSIMO p/ venda nua', color: 'red' };
  }

  function rsiBadge(rsi) {
    if (rsi == null) return { cls: 'nt', label: '—' };
    if (rsi > 70) return { cls: 'ob', label: 'SOBRECOMPRADO — opções CARAS para compradores' };
    if (rsi >= 60) return { cls: 'hi', label: 'ELEVADO — cuidado compradores' };
    if (rsi >= 40) return { cls: 'nt', label: 'NEUTRO' };
    if (rsi >= 30) return { cls: 'lo', label: 'DEPRIMIDO — oportunidade para CSP?' };
    return { cls: 'os', label: 'SOBREVENDIDO — suporte técnico para CSP' };
  }

  function renderMercado({ macro, tech, quote, contract, action, earningsRadar, macroCalendar }) {
    // -------- VIX gauge --------
    const vix = macro?.vix ?? null;
    const vixVal = vix != null ? fmtEu(vix, 2) : '—';
    const vixHtml = semicircleGauge({
      value: vix ?? 0,
      min: 10, max: 40,
      zones: [
        { from: 10, to: 15, color: '#3fb950' },
        { from: 15, to: 20, color: '#d29922' },
        { from: 20, to: 25, color: '#f0883e' },
        { from: 25, to: 40, color: '#f85149' },
      ],
      valueLabel: vixVal,
      subLabel: 'VIX',
    });
    const label = vixLabel(vix);
    const v5 = macro?.vixChange5d;
    const v5arrow = v5 == null ? '' : v5 >= 0 ? '↑' : '↓';
    $('vixGauge').innerHTML = vixHtml;
    $('vixKv').innerHTML = [
      ['Regime', label.label, label.color === 'red' ? 'down' : label.color === 'green' ? 'up' : 'warn'],
      ['Variação 5d', v5 == null ? '—' : `${v5arrow} ${fmtSignedPct(v5, 2)}`, (v5 ?? 0) >= 0 ? 'down' : 'up'],
      ['US 10Y', macro?.us10y != null ? `${fmtEu(macro.us10y, 2)}%` : '—', ''],
      ['DXY', macro?.dxy != null ? fmtEu(macro.dxy, 2) : '—', ''],
      ['Ouro', macro?.gold != null ? `$${fmtEu(macro.gold, 2)}` : '—', ''],
    ].map((r) => kvRow(r[0], r[1], r[2])).join('');

    // -------- RSI gauge + momentum ---------
    const rsi = tech?.rsi ?? null;
    const rsiHtml = semicircleGauge({
      value: rsi ?? 50, min: 0, max: 100,
      zones: [
        { from: 0, to: 30, color: '#3fb950' },
        { from: 30, to: 70, color: '#58a6ff' },
        { from: 70, to: 100, color: '#f85149' },
      ],
      valueLabel: rsi != null ? fmtEu(rsi, 1) : '—',
      subLabel: 'RSI(14)',
    });
    $('rsiGauge').innerHTML = rsiHtml;

    const trendClass = tech?.trend === 'uptrend' ? 'up'
      : tech?.trend === 'downtrend' ? 'down' : 'side';
    const trendArrow = { uptrend: '↑', sideways: '→', downtrend: '↓' }[tech?.trend] || '?';
    const trendHtml = `<span class="trend-pill ${trendClass}">${trendArrow} ${(tech?.trend || '—').toUpperCase()}</span>`;
    const rsiB = rsiBadge(rsi);
    const rsiBadgeHtml = `<span class="rsi-badge ${rsiB.cls}">${rsiB.label}</span>`;
    const volRatioTxt = tech?.volRatio == null ? '—'
      : tech.volRatio > 1.2 ? `${fmtEu((tech.volRatio - 1) * 100, 0)}% acima da média 20d`
      : tech.volRatio < 0.8 ? `${fmtEu((1 - tech.volRatio) * 100, 0)}% abaixo da média 20d`
      : `normal (${fmtEu(tech.volRatio, 2)}x)`;
    $('momentumKv').innerHTML = [
      ['Tendência', trendHtml, ''],
      ['RSI zone', rsiBadgeHtml, ''],
      ['Momentum 5d', tech?.mom5d != null ? fmtSignedPct(tech.mom5d) : '—',
        (tech?.mom5d ?? 0) >= 0 ? 'up' : 'down'],
      ['Momentum 20d', tech?.mom20d != null ? fmtSignedPct(tech.mom20d) : '—',
        (tech?.mom20d ?? 0) >= 0 ? 'up' : 'down'],
      ['Preço vs SMA20', tech?.vsSma20 != null ? fmtSignedPct(tech.vsSma20) : '—',
        (tech?.vsSma20 ?? 0) >= 0 ? 'up' : 'down'],
      ['Preço vs SMA50', tech?.vsSma50 != null ? fmtSignedPct(tech.vsSma50) : '—',
        (tech?.vsSma50 ?? 0) >= 0 ? 'up' : 'down'],
      ['ATR(14)', tech?.atrPct != null ? `${fmtEu(tech.atrPct, 2)}% ($${fmtEu(tech.atr ?? 0, 2)})` : '—', ''],
      ['Volume', volRatioTxt, tech?.volRatio > 1.2 ? 'up' : tech?.volRatio < 0.8 ? 'down' : ''],
      ['Bollinger Band %', tech?.bbPosition != null ? `${fmtEu(tech.bbPosition, 0)}%` : '—', ''],
    ].map((r) => kvRow(r[0], r[1], r[2])).join('');

    // -------- Technical charts (price / RSI / volume) -------
    renderTechnicalCharts(tech || {}, action);

    // -------- IV vs RV chart ---------
    renderVolChart({
      series: tech?.series || [],
      rvSeries: tech?.rvSeries,
      ivPct: quote?.atmIv != null ? quote.atmIv : contract?.ivPct,
    });

    // -------- RSI interpretation ---------
    renderRsiInterp(tech, action);

    // -------- Support/Resistance range bar (20d + 50d + pivot) --------
    const price = quote?.price ?? tech?.price ?? null;
    const sup = tech?.support, res = tech?.resistance;
    const sup50 = tech?.support50, res50 = tech?.resistance50;
    const pivot = tech?.pivotPoint;
    const s20 = tech?.sma20, s50 = tech?.sma50;
    const strike = contract?.K;
    if (price != null && sup != null && res != null && res > sup) {
      // Use the widest range (50d) as bar boundaries so every level fits.
      const lo = Math.min(sup50 ?? sup, sup);
      const hi = Math.max(res50 ?? res, res);
      const span = hi - lo;
      const pct = (v) => ((v - lo) / span) * 100;
      const clamp = (x) => Math.max(0, Math.min(100, x));
      const pPos = clamp(pct(price));
      const zone = price < sup ? 'ABAIXO DO SUPORTE — risco elevado'
        : price > res ? 'ACIMA DA RESISTÊNCIA — rompimento'
        : 'DENTRO DA ZONA 20d — preço em range';
      const zoneCls = price < sup ? 'down' : price > res ? 'warn' : 'up';
      let strikeConcl = '';
      if (strike != null && isFinite(strike)) {
        const distPrice = ((strike - price) / price) * 100;
        const distSup = ((strike - sup) / sup) * 100;
        const cushion = strike < sup ? '✅ abaixo do suporte — zona segura'
          : strike < price ? 'ℹ strike entre suporte e preço'
          : '⚠ strike acima do preço — risco direcional';
        strikeConcl = `Seu strike $${fmtEu(strike, 2)} está ${fmtSignedPct(distPrice, 2)} do preço e ${fmtSignedPct(distSup, 2)} do suporte 20d — ${cushion}`;
      }
      $('srBox').innerHTML = `
        <div class="range-bar">
          <div class="fill" style="left:0;right:${(100 - pPos).toFixed(1)}%"></div>
          <div class="marker" style="left:${clamp(pct(sup)).toFixed(1)}%;background:#3fb950" title="Suporte 20d"></div>
          <div class="marker" style="left:${clamp(pct(res)).toFixed(1)}%;background:#f85149" title="Resistência 20d"></div>
          ${s20 != null ? `<div class="marker" style="left:${clamp(pct(s20)).toFixed(1)}%;background:#bc8cff" title="SMA20"></div>` : ''}
          ${s50 != null ? `<div class="marker" style="left:${clamp(pct(s50)).toFixed(1)}%;background:#f0883e" title="SMA50"></div>` : ''}
          ${pivot != null ? `<div class="marker" style="left:${clamp(pct(pivot)).toFixed(1)}%;background:#58a6ff;opacity:0.6" title="Pivot"></div>` : ''}
          ${strike != null && strike >= lo && strike <= hi ? `<div class="marker" style="left:${clamp(pct(strike)).toFixed(1)}%;background:#e3b341;width:2px;height:14px" title="Strike"></div>` : ''}
          <span class="tick" style="left:0%">$${fmtEu(lo, 0)}</span>
          <span class="tick" style="left:100%">$${fmtEu(hi, 0)}</span>
          <span class="tick" style="left:${pPos.toFixed(1)}%;color:var(--blue)">● $${fmtEu(price, 2)}</span>
        </div>
        <div class="kv" style="margin-top:28px">
          ${res50 != null ? kvRow('Resistência 50d', `$${fmtEu(res50, 2)} <span style="color:var(--text-dim)">(${fmtSignedPct(((res50 - price) / price) * 100, 2)})</span>`, 'down') : ''}
          ${kvRow('Resistência 20d', `$${fmtEu(res, 2)} <span style="color:var(--text-dim)">(${fmtSignedPct(((res - price) / price) * 100, 2)})</span>`, 'down')}
          ${kvRow('Preço atual', `$${fmtEu(price, 2)}`, '')}
          ${pivot != null ? kvRow('Pivot diário', `$${fmtEu(pivot, 2)}`, '') : ''}
          ${kvRow('Suporte 20d', `$${fmtEu(sup, 2)} <span style="color:var(--text-dim)">(${fmtSignedPct(((sup - price) / price) * 100, 2)})</span>`, 'up')}
          ${sup50 != null ? kvRow('Suporte 50d', `$${fmtEu(sup50, 2)} <span style="color:var(--text-dim)">(${fmtSignedPct(((sup50 - price) / price) * 100, 2)})</span>`, 'up') : ''}
          ${s20 != null ? kvRow('SMA 20', `$${fmtEu(s20, 2)}`, '') : ''}
          ${s50 != null ? kvRow('SMA 50', `$${fmtEu(s50, 2)}`, '') : ''}
        </div>
        <div class="mi" style="margin-top:10px;padding:8px 10px;background:rgba(88,166,255,0.06);border-left:2px solid var(--blue);border-radius:0 3px 3px 0">
          <strong style="color:${zoneCls === 'down' ? 'var(--red)' : zoneCls === 'warn' ? 'var(--amber)' : 'var(--green)'}">${zone}.</strong>
          ${strikeConcl ? '<br/>' + strikeConcl : ''}
        </div>
      `;
    } else {
      $('srBox').innerHTML = '<div class="empty">Sem dados técnicos.</div>';
    }

    renderMacroTimeline(macro, contract, macroCalendar);
    renderEarningsRadar(quote, contract, earningsRadar);
  }

  // Macro calendar — compact table layout so event descriptions never overflow
  // the card. Uses the DTE-aware calendar when available; falls back to
  // `macro.upcomingEnriched` or plain `macro.upcoming`.
  function renderMacroTimeline(macro, contract, calendar) {
    const el = $('macroTimeline');
    if (!el) return;
    const dte = contract?.dte ?? 30;
    const list = Array.isArray(calendar) && calendar.length
      ? calendar
      : (macro?.upcomingEnriched?.length
          ? macro.upcomingEnriched
          : (macro?.upcoming || []).map((e) => ({
              ...e,
              dateEu: e.date,
              withinDTE: dte > 0 && e.daysUntil <= dte,
              description: '',
              impact: '',
            })));
    if (!list.length) {
      el.innerHTML = '<div class="empty">Sem eventos próximos.</div>';
      return;
    }
    const COLOR = { FOMC: '#f85149', ECB: '#bc8cff', CPI: '#58a6ff', NFP: '#e3b341' };
    const sliced = list.slice(0, 8);
    const withinCount = sliced.filter((e) => e.withinDTE).length;

    const banner = withinCount > 0
      ? `<div style="background:rgba(248,81,73,0.1);border:1px solid rgba(248,81,73,0.3);border-radius:3px;padding:8px 12px;margin-bottom:10px;font-size:11px;color:#f85149;line-height:1.5;">
          ⚠ <strong>${withinCount}</strong> evento(s) macro dentro do período da opção (${dte}d):
          ${sliced.filter((e) => e.withinDTE).map((e) => escapeHtml(e.event)).join(', ')}
        </div>`
      : `<div style="background:rgba(63,185,80,0.08);border:1px solid rgba(63,185,80,0.25);border-radius:3px;padding:8px 12px;margin-bottom:10px;font-size:11px;color:#3fb950;">
          ✅ Sem eventos macro críticos dentro do período da opção.
        </div>`;

    const rows = sliced.map((e) => {
      const d = e.daysUntil ?? 0;
      const inPeriod = !!e.withinDTE;
      const rowBg = inPeriod ? 'rgba(248,81,73,0.05)' : 'transparent';
      const daysColor = inPeriod ? '#f85149' : d <= 7 ? '#f85149' : d <= 14 ? '#e3b341' : '#8b949e';
      const evColor = COLOR[e.event] || '#8b949e';
      const statusBadge = inPeriod
        ? '<span style="background:rgba(248,81,73,0.15);color:#f85149;padding:1px 6px;border-radius:2px;font-size:9px;font-weight:600;letter-spacing:.08em;">NO PERÍODO</span>'
        : '<span style="background:rgba(63,185,80,0.12);color:#3fb950;padding:1px 6px;border-radius:2px;font-size:9px;font-weight:600;letter-spacing:.08em;">FORA</span>';
      const dateTxt = e.dateEu || e.date || '—';
      const desc = e.description || '';
      return `<tr style="background:${rowBg};border-bottom:1px solid rgba(30,45,64,0.5);">
        <td style="padding:7px 8px;white-space:nowrap;">
          <span style="background:${evColor}22;color:${evColor};padding:2px 7px;border-radius:2px;font-size:10px;font-weight:600;letter-spacing:.06em;">${escapeHtml(e.event)}</span>
        </td>
        <td style="padding:7px 8px;color:var(--text-dim);font-size:10.5px;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(desc)}</td>
        <td style="padding:7px 8px;color:var(--text);white-space:nowrap;font-family:var(--mono);font-size:11px;">${escapeHtml(dateTxt)}</td>
        <td style="padding:7px 8px;text-align:right;color:${daysColor};font-weight:600;white-space:nowrap;">${d}d</td>
        <td style="padding:7px 8px;text-align:right;white-space:nowrap;">${statusBadge}</td>
      </tr>`;
    }).join('');

    el.innerHTML = `
      ${banner}
      <div style="width:100%;overflow-x:auto;">
        <table style="width:100%;min-width:100%;border-collapse:collapse;font-family:var(--mono);font-size:11px;table-layout:auto;">
          <thead>
            <tr style="border-bottom:1px solid var(--border);">
              <th style="text-align:left;padding:5px 8px;font-size:9px;color:var(--text-dim);letter-spacing:.1em;text-transform:uppercase;">Evento</th>
              <th style="text-align:left;padding:5px 8px;font-size:9px;color:var(--text-dim);letter-spacing:.1em;text-transform:uppercase;">Descrição</th>
              <th style="text-align:left;padding:5px 8px;font-size:9px;color:var(--text-dim);letter-spacing:.1em;text-transform:uppercase;">Data</th>
              <th style="text-align:right;padding:5px 8px;font-size:9px;color:var(--text-dim);letter-spacing:.1em;text-transform:uppercase;">Dias</th>
              <th style="text-align:right;padding:5px 8px;font-size:9px;color:var(--text-dim);letter-spacing:.1em;text-transform:uppercase;">Status</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function dateLabel(iso) {
    if (!iso) return '';
    const d = new Date(iso + 'T12:00:00Z');
    return d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
  }

  function renderEarningsRadar(quote, contract, radar) {
    const el = $('earningsRadar');
    const dte = contract?.dte ?? null;
    const own = radar?.ownEarnings;
    const peers = radar?.peers || [];

    if (!own?.date && !quote?.nextEarnings) {
      el.innerHTML = `<div class="empty">Yahoo não retornou data de earnings para esse ticker.</div>`;
      return;
    }

    const ownDate = own?.date || quote?.nextEarnings;
    const ownDays = own?.daysUntil ?? quote?.daysToEarnings;
    const ownInPeriod = own?.withinDTE ?? (dte != null && ownDays != null && ownDays <= dte);
    const danger = ownDays != null && (ownDays <= 7 || ownInPeriod);
    const ivDec = quote?.atmIv != null ? quote.atmIv / 100 : null;
    const T = ownDays != null ? Math.max(ownDays / 365, 1 / 365) : null;
    const movePct = ivDec != null && T != null ? ivDec * Math.sqrt(T) * 100 : null;

    const peersInPeriod = peers.filter((p) => p.withinDTE);
    const peersHtml = peers.length
      ? peers.slice(0, 6).map((p) => {
          const badge = p.withinDTE
            ? '<span class="vbadge vbadge-r">DENTRO ⚠</span>'
            : '<span class="vbadge vbadge-g">FORA ✅</span>';
          return `<div class="ev ${p.withinDTE ? 'red within' : 'gray'}">
            <span class="badge ${p.withinDTE ? 'red' : 'gray'}">${escapeHtml(p.symbol)}</span>
            <span style="font-family:var(--mono);font-size:11px">${escapeHtml(p.date || '—')}</span>
            <span style="color:var(--text-dim);font-size:11px">em ${p.daysUntil ?? '—'}d</span>
            ${badge}
            <span style="flex-basis:100%;color:var(--text-dim);font-size:10.5px;padding-left:20px">${escapeHtml(p.note || '')}</span>
          </div>`;
        }).join('')
      : '<div class="mi" style="color:var(--text-dim)">Sem earnings relevantes de peers no período.</div>';

    const peerSummary = peersInPeriod.length
      ? `<div class="mi" style="color:var(--amber);margin-top:6px">⚠ ${peersInPeriod.length} peer(s) com earnings dentro do período — pode causar movimento setorial.</div>`
      : '';

    el.innerHTML = `
      <div class="countdown ${danger ? 'danger' : ''}">
        <div>
          <div class="lbl">Próprio (${escapeHtml(own?.symbol || quote?.symbol || '')})</div>
          <div style="font-weight:600;font-size:16px;margin-top:2px">${escapeHtml(ownDate || '—')}</div>
        </div>
        <div style="text-align:right">
          <div class="big">${ownDays != null ? ownDays + 'd' : '—'}</div>
          <div class="lbl">${ownInPeriod ? 'DENTRO DO PERÍODO ⚠' : 'FORA DO PERÍODO ✅'}</div>
        </div>
      </div>
      <div class="kv" style="margin-top:10px">
        ${kvRow('Movimento implícito até earnings', movePct != null ? `±${fmtEu(movePct, 2)}%` : '—', 'warn')}
        ${kvRow('IV ATM atual', quote?.atmIv != null ? `${fmtEu(quote.atmIv, 2)}%` : '—', '')}
        ${kvRow('IV Rank', quote?.ivRank != null ? `${quote.ivRank}/100` : '—', '')}
        ${kvRow('Surpresa trimestral', quote?.earningsSurprisePct != null ? fmtSignedPct(quote.earningsSurprisePct * 100) : '—', '')}
      </div>
      <div class="sh bl" style="margin-top:14px">Peers</div>
      ${peersHtml}
      ${peerSummary}
    `;
  }

  function renderQuoteBox() { /* deprecated */ }

  // ==========================================================================
  // Portfolio / Margin tab
  // ==========================================================================
  const { bsGreeks, probItm, calcPnLAtExpiry, actionMeta } = window.OT_MATH;

  function _box(label, value, verdictLbl, verdictColor, interp) {
    const v = verdictLbl
      ? `<span class="vbadge vbadge-${verdictColor}">${escapeHtml(verdictLbl)}</span>`
      : '';
    return `
      <div class="mbox">
        <div class="ml">${escapeHtml(label)}</div>
        <div class="mv">${value}${v}</div>
        ${interp ? `<div class="ms">${escapeHtml(interp)}</div>` : ''}
      </div>`;
  }

  function _fmtEur(x) { return isFinite(x) ? '€' + fmtEu(x, 2) : '—'; }
  function _fmtUsdSigned(x) {
    if (!isFinite(x)) return '—';
    return (x >= 0 ? '+' : '-') + '$' + fmtEu(Math.abs(x), 2);
  }

  function _renderAccountHealth(ctx) {
    const { ibkr } = ctx;
    const { nlv, margin, excess, posMargin } = ibkr;
    if (nlv <= 0) return '';

    const marginPct = (margin / nlv) * 100;
    let mVerdict = 'CONFORTÁVEL', mColor = 'g', mInterp = 'Margem dentro de zona saudável (<30% do NLV).';
    if (marginPct >= 70) { mVerdict = 'CRÍTICO 🚨'; mColor = 'r'; mInterp = 'Risco elevado de margin call — reduzir posições.'; }
    else if (marginPct >= 50) { mVerdict = 'ELEVADO'; mColor = 'r'; mInterp = 'Margem passando de 50% do NLV — zona de alerta.'; }
    else if (marginPct >= 30) { mVerdict = 'MODERADO'; mColor = 'a'; mInterp = 'Margem entre 30-50% — aceitável mas sem folga.'; }

    const excessPct = (excess / nlv) * 100;
    let eVerdict = 'SÓLIDO', eColor = 'g', eInterp = 'Liquidez suficiente para absorver movimentos.';
    if (excessPct <= 10) { eVerdict = 'CRÍTICO 🚨'; eColor = 'r'; eInterp = '⚠ Risco de margin call elevado.'; }
    else if (excessPct <= 20) { eVerdict = 'BAIXO'; eColor = 'r'; eInterp = 'Excess liquidity apertado — cuidado com volatilidade.'; }
    else if (excessPct <= 40) { eVerdict = 'OK'; eColor = 'a'; eInterp = 'Liquidez razoável, monitorar.'; }

    let pVerdict = 'PEQUENA', pColor = 'g', pInterp = 'Posição pequena relativa ao capital — baixo risco concentrado.';
    const posPct = nlv > 0 ? (posMargin / nlv) * 100 : 0;
    if (posPct >= 10) { pVerdict = 'MUITO GRANDE'; pColor = 'r'; pInterp = 'Posição representa grande fatia do capital — risco concentrado alto.'; }
    else if (posPct >= 5) { pVerdict = 'GRANDE'; pColor = 'a'; pInterp = 'Posição significativa — monitorar gestão de risco.'; }
    else if (posPct >= 2) { pVerdict = 'OK'; pColor = 'a'; pInterp = 'Posição moderada dentro de parâmetros.'; }

    const html = `
      <div class="card">
        <div class="sh bl">Saúde da Conta</div>
        <div class="grid-4" style="margin-bottom:4px">
          ${_box('NLV Total', _fmtEur(nlv), 'REFERÊNCIA', 'b', 'Base de cálculo para todos os limites de risco.')}
          ${_box('Margem Utilizada',
            `${_fmtEur(margin)} <span style="color:var(--text-dim);font-size:11px">(${fmtEu(marginPct, 1)}%)</span>`,
            mVerdict, mColor, mInterp)}
          ${_box('Excess Liquidity',
            `${_fmtEur(excess)} <span style="color:var(--text-dim);font-size:11px">(${fmtEu(excessPct, 1)}%)</span>`,
            eVerdict, eColor, eInterp)}
          ${_box('Esta Posição / NLV',
            `${_fmtEur(posMargin)} <span style="color:var(--text-dim);font-size:11px">(${fmtEu(posPct, 1)}%)</span>`,
            pVerdict, pColor, pInterp)}
        </div>
        <div class="margin-bar-wrap">
          <div class="labels"><span>Margem utilizada (% do NLV)</span><span id="marginPctLabel">${fmtEu(marginPct, 1)}%</span></div>
          <div class="track"><div class="fill" id="marginBar"
            style="width:${Math.min(marginPct, 100)}%;background:${marginPct > 70 ? '#f85149' : marginPct > 50 ? '#e3b341' : '#3fb950'}"></div></div>
          <div class="scale"><span>0%</span><span>30%</span><span>50%</span><span>70%</span><span>100%</span></div>
        </div>
      </div>`;
    return html;
  }

  function _renderPnlTracker(ctx) {
    const { ibkr, inp, qty, entryBasis, marketValue, unrealizedPnL, pctCaptured, daysHeld, daysRemaining } = ctx;
    if (ibkr.entryPrem <= 0) {
      return `
        <div class="card">
          <div class="sh bl">Progresso da Posição</div>
          <div class="margem-placeholder" style="padding:24px">
            Preencha <strong>Prêmio entrada</strong> e <strong>Data entrada</strong> para ver o P&amp;L realizado.
          </div>
        </div>`;
    }

    const pctClamp = Math.max(-50, Math.min(100, pctCaptured));
    const barWidth = Math.max(0, Math.min(100, pctCaptured));
    const barColor = pctCaptured >= 75 ? '#3fb950' : pctCaptured >= 50 ? '#3fb950' : '#58a6ff';

    // Recommendation (first match wins, ordered by severity).
    const stopLossAmount = entryBasis * 2;
    let recoClass, recoText;
    if (unrealizedPnL < -stopLossAmount) {
      recoClass = 'r';
      recoText = `🚨 <strong>STOP:</strong> Posição perdendo 2× o prêmio recebido (${_fmtUsdSigned(unrealizedPnL)}). Fechar imediatamente.`;
    } else if (daysRemaining <= 7) {
      recoClass = 'r';
      recoText = `🚨 <strong>GAMMA RISCO:</strong> Apenas ${daysRemaining} dia(s) até vencimento. Gamma pode dobrar delta perto do strike. Fechar.`;
    } else if (pctCaptured >= 75) {
      recoClass = 'gb';
      recoText = `✅ <strong>FECHAR AGORA:</strong> Capturou ${fmtEu(pctCaptured, 1)}% do prêmio. Risco/retorno favorece fechar.`;
    } else if (pctCaptured >= 50 && daysRemaining > 7) {
      recoClass = 'g';
      recoText = `✅ <strong>CONSIDERAR FECHAR:</strong> Regra dos 50% atingida (${fmtEu(pctCaptured, 1)}%). ${daysRemaining} dias restantes.`;
    } else if (daysRemaining <= 14 && pctCaptured < 25) {
      recoClass = 'a';
      recoText = `⚠ <strong>ATENÇÃO:</strong> Pouco prêmio capturado (${fmtEu(pctCaptured, 1)}%) com DTE curto (${daysRemaining}d). Avaliar saída.`;
    } else {
      recoClass = 'b';
      recoText = `⏳ <strong>MANTER:</strong> Posição dentro dos parâmetros. Continuar monitorando.`;
    }

    const html = `
      <div class="card">
        <div class="sh bl">Progresso da Posição</div>
        <div class="grid-3" style="margin-bottom:10px">
          ${_box('Prêmio Recebido', `$${fmtEu(entryBasis, 2)}`, 'ENTRADA', 'b',
            `${fmtEu(ibkr.entryPrem, 2)}/share × 100 × ${qty} contrato(s).`)}
          ${_box('Valor Atual Opção', `$${fmtEu(marketValue, 2)}`, 'MERCADO', 'b',
            `${fmtEu(inp.premium, 2)}/share (prêmio corrente do campo principal).`)}
          ${_box('P&L Realizado',
            `${_fmtUsdSigned(unrealizedPnL)}`,
            unrealizedPnL > 0 ? 'LUCRO' : unrealizedPnL < 0 ? 'PERDA' : '—',
            unrealizedPnL > 0 ? 'g' : unrealizedPnL < 0 ? 'r' : 'b',
            `${fmtEu(pctCaptured, 1)}% do prêmio máximo.`)}
        </div>
        <div style="font-size:11px;color:var(--text-dim);display:flex;justify-content:space-between;margin-bottom:3px;font-family:var(--mono)">
          <span>% Capturado</span>
          <span style="color:${barColor};font-weight:600">${fmtEu(pctClamp, 1)}%</span>
        </div>
        <div class="progress-bar-wrap">
          <div class="progress-bar-fill" style="width:${barWidth}%;background:${barColor}">
            ${barWidth > 12 ? fmtEu(pctClamp, 0) + '%' : ''}
          </div>
        </div>
        <div style="display:flex;gap:16px;font-size:11px;color:var(--text-dim);font-family:var(--mono);margin-top:6px">
          <span>Dias na posição: <strong style="color:var(--text)">${daysHeld}</strong></span>
          <span>Dias restantes: <strong style="color:var(--text)">${daysRemaining}</strong></span>
          <span>Total planejado: <strong style="color:var(--text)">${daysHeld + daysRemaining}</strong></span>
        </div>
        <div class="reco-box ${recoClass}">${recoText}</div>
      </div>`;
    return html;
  }

  function _renderStressTest(ctx) {
    const { ibkr, inp, qty, unrealizedPnL } = ctx;
    if (ibkr.nlv <= 0 || ibkr.posMargin <= 0) return '';

    const actionLc = String(inp.action || 'SELL_PUT').toLowerCase();
    // Stress model (simplified broker-style). Short put: margin rises as
    // the put becomes ITM. We approximate:
    //   base = strike * 100 * qty * 0.10  (10% of notional floor)
    //   itm  = max(K - P, 0) * 100 * qty
    //   marginAt(P) = max(base, itm + base)
    const base = inp.K * 100 * qty * 0.10;
    const marginAt = (P) => {
      if (actionLc === 'sell_put') return Math.max(base, Math.max(inp.K - P, 0) * 100 * qty + base);
      if (actionLc === 'sell_call') return Math.max(base, Math.max(P - inp.K, 0) * 100 * qty + base);
      return ibkr.posMargin;
    };

    const moves = [-0.05, -0.10, -0.15, -0.20, -0.25, -0.30];
    // Use entry premium if available so P&L reflects account position; fall
    // back to current market premium.
    const referencePrem = ibkr.entryPrem > 0 ? ibkr.entryPrem : inp.premium;

    let firstCallIdx = -1;
    const rowsHtml = moves.map((m, idx) => {
      const P = inp.S * (1 + m);
      const pnlAt = calcPnLAtExpiry(inp.action, P, inp.K, referencePrem, qty);
      const addedMargin = Math.max(0, marginAt(P) - ibkr.posMargin);
      const lossAtP = Math.max(0, -pnlAt);
      const newExcess = ibkr.excess - addedMargin - lossAtP;
      const marginCall = newExcess <= 0;
      if (marginCall && firstCallIdx === -1) firstCallIdx = idx;
      const rowCls = marginCall ? 'danger' : (newExcess < ibkr.excess * 0.3 ? 'warn' : '');
      const status = marginCall ? '🚨 MARGIN CALL' : (newExcess < ibkr.excess * 0.3 ? '⚠ ATENÇÃO' : '✅ SEGURO');
      return `
        <tr class="${rowCls}">
          <td>${(m * 100).toFixed(0)}%</td>
          <td>$${fmtEu(P, 2)}</td>
          <td class="${pnlAt >= 0 ? 'up' : 'down'}">${_fmtUsdSigned(pnlAt)}</td>
          <td>${_fmtEur(marginAt(P))}</td>
          <td>${_fmtEur(Math.max(0, newExcess))}</td>
          <td>${status}</td>
        </tr>`;
    }).join('');

    // Find critical price (binary search-ish over a finer grid).
    let critPct = null, critPrice = null;
    for (let pct = -1; pct >= -40; pct--) {
      const m = pct / 100;
      const P = inp.S * (1 + m);
      const pnlAt = calcPnLAtExpiry(inp.action, P, inp.K, referencePrem, qty);
      const addedMargin = Math.max(0, marginAt(P) - ibkr.posMargin);
      const lossAtP = Math.max(0, -pnlAt);
      const newExcess = ibkr.excess - addedMargin - lossAtP;
      if (newExcess <= 0) { critPct = pct; critPrice = P; break; }
    }
    const critLine = critPct != null
      ? `Nível crítico: <strong style="color:var(--red)">$${fmtEu(critPrice, 2)}</strong> (${critPct}% do preço atual).`
      : `Nenhum margin call dentro de quedas de -40% — posição muito bem dimensionada.`;
    const absorbLine = firstCallIdx >= 0
      ? `Sua conta suporta quedas de até <strong>${Math.abs(moves[Math.max(0, firstCallIdx - 1)] * 100)}%</strong> antes de atingir margin call.`
      : `Sua conta suporta toda a faixa testada (até -30%) sem margin call.`;

    return `
      <div class="card">
        <div class="sh rd">Stress Test — o que acontece se o ativo cair?</div>
        <div class="tbl-wrap"><table class="tbl">
          <thead><tr>
            <th>Queda</th><th>Preço</th><th>P&amp;L</th><th>Margem Est.</th><th>Excess Est.</th><th>Status</th>
          </tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table></div>
        <div class="reco-box ${firstCallIdx >= 0 ? 'a' : 'g'}" style="margin-top:12px">
          <strong>CONCLUSÃO:</strong> <span class="t">${absorbLine} ${critLine}</span>
        </div>
      </div>`;
  }

  function _renderGreeksSensitivity(ctx) {
    const { inp, qty } = ctx;
    const meta = actionMeta(inp.action);
    const T = Math.max(inp.dte / 365, 1 / 365);
    const sigma = inp.ivPct / 100;
    const r = inp.rfreePct / 100;
    if (!(sigma > 0) || !(T > 0) || !(inp.S > 0)) return '';

    const BE = meta.type === 'put' ? inp.K - inp.premium : inp.K + inp.premium;
    const priceRows = [
      { label: '+10%', price: inp.S * 1.10 },
      { label: '+5%',  price: inp.S * 1.05 },
      { label: 'ATUAL', price: inp.S, current: true },
      { label: '-5%',  price: inp.S * 0.95 },
      { label: '-10%', price: inp.S * 0.90 },
      { label: '-15%', price: inp.S * 0.85 },
      { label: 'Strike', price: inp.K, strike: true },
      { label: 'Breakeven', price: BE, be: true },
    ];

    const referencePrem = ctx.ibkr.entryPrem > 0 ? ctx.ibkr.entryPrem : inp.premium;

    const body = priceRows.map((r0) => {
      const g = bsGreeks({ S: r0.price, K: inp.K, T, r, sigma, q: 0, type: meta.type });
      const rawDelta = Math.abs(g.delta);
      const pItm = probItm({ S: r0.price, K: inp.K, T, r, sigma, q: 0, type: meta.type }) * 100;
      const pnl = calcPnLAtExpiry(inp.action, r0.price, inp.K, referencePrem, qty);
      let status;
      if (rawDelta < 0.20) status = '✅ Deep OTM';
      else if (rawDelta < 0.35) status = '✅ OTM';
      else if (rawDelta < 0.45) status = '⚠ Aproximando';
      else if (rawDelta < 0.55) status = '⚠ Quase ATM';
      else status = '🚨 ATM/ITM';
      const rowCls = r0.current ? 'hl' : r0.strike ? 'strike' : r0.be ? 'be' : rawDelta >= 0.45 ? 'warn' : '';
      const pnlCls = pnl >= 0 ? 'up' : 'down';
      return `
        <tr class="${rowCls}">
          <td>${r0.label}</td>
          <td>$${fmtEu(r0.price, 2)}</td>
          <td class="${pnlCls}">${_fmtUsdSigned(pnl)}</td>
          <td>${fmtEu(rawDelta, 2)}</td>
          <td>${fmtEu(pItm, 1)}%</td>
          <td>${status}</td>
        </tr>`;
    }).join('');

    return `
      <div class="card">
        <div class="sh pu">Sensibilidade de Delta / Prob ITM</div>
        <div class="tbl-wrap"><table class="tbl">
          <thead><tr>
            <th>Preço</th><th>Nível</th><th>P&amp;L</th><th>|Δ|</th><th>Prob ITM</th><th>Status</th>
          </tr></thead>
          <tbody>${body}</tbody>
        </table></div>
        <div style="margin-top:8px;font-size:11px;color:var(--text-dim);line-height:1.5">
          Delta indica aproximadamente a prob. de expirar ITM. Movimentos de delta de 0,20 → 0,50
          sinalizam aceleração do gamma — se cruzar 0,40 com DTE curto, considere defesa ativa.
        </div>
      </div>`;
  }

  function renderMarginTab(ctx) {
    const box = document.getElementById('margemContent');
    if (!box) return;
    if (!ctx || !ctx.ibkr) {
      box.innerHTML = `<div class="margem-placeholder">Dados incompletos.</div>`;
      return;
    }
    const { ibkr } = ctx;
    const hasAccount = ibkr.nlv > 0 && ibkr.margin > 0 && ibkr.excess > 0 && ibkr.posMargin > 0;
    const hasPosition = ibkr.entryPrem > 0;

    if (!hasAccount && !hasPosition) {
      box.innerHTML = `
        <div class="margem-placeholder">
          Preencha <strong style="color:var(--blue)">NLV, Margem total, Excess Liquidity, Margem posição</strong>
          e <strong style="color:var(--blue)">Prêmio entrada / Data entrada</strong> no painel à esquerda
          para ver a análise completa.
        </div>`;
      return;
    }

    let html = '';
    if (hasAccount) html += _renderAccountHealth(ctx);
    html += _renderPnlTracker(ctx);
    if (hasAccount) html += _renderStressTest(ctx);
    html += _renderGreeksSensitivity(ctx);
    box.innerHTML = html;
  }

  window.OT_RENDER = {
    renderMarketStrip,
    renderQuoteBox,
    renderScore,
    renderScoreBreakdown,
    renderMetrics,
    renderProbs,
    renderPayoff,
    renderGreeks,
    renderScenarios,
    renderKelly,
    renderNews,
    renderMercado,
    renderAlerts,
    renderTechnicalCharts,
    renderStopLoss,
    renderRiskSim,
    renderRsiInterp,
    renderMarginTab,
    setAi,
    setStatus,
    setLoader,
    setLiveStatus,
  };
})();
