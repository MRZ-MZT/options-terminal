// ============================================================================
// app.js — application state, smart fetch pipeline, and analysis orchestration.
// ============================================================================
(function () {
  'use strict';

  const M = window.OT_MATH;
  const API = window.OT_API;
  const R = window.OT_RENDER;

  const EUR_RATE = 0.847;
  const toEur = (usd) => usd * EUR_RATE;

  const DEBOUNCE_MS = 800;

  // ------------------------- State -----------------------------------------
  const state = {
    action: 'SELL_PUT',
    live: { quote: null, technicals: null, macro: null, news: [] },
    lastAnalysis: null,
    aiStream: null,
    fetching: false,
  };

  // ------------------------- Helpers ---------------------------------------
  function $(id) { return document.getElementById(id); }
  function num(id, fallback = 0) {
    const v = parseFloat($(id).value);
    return isFinite(v) ? v : fallback;
  }
  function debounce(fn, ms) {
    let t = null;
    return function (...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), ms);
    };
  }

  function readInputs() {
    return {
      action: state.action,
      ticker: ($('ticker').value || '').trim().toUpperCase(),
      S: num('spot'),
      K: num('strike'),
      premium: num('premium'),
      dte: Math.max(window.currentDTE || num('dte', 1), 0),
      ivPct: num('iv'),
      ivRank: num('ivRank'),
      rfreePct: num('rfree'),
      contracts: Math.max(parseInt($('contracts').value, 10) || 1, 1),
      pWinOverride: $('pWin').value === '' ? null : num('pWin') / 100,
      account: num('account', 45000),
      kFrac: num('kFrac', 0.5),
      kCap: num('kCap', 5) / 100,
      overrides: {
        delta: $('delta').value === '' ? null : num('delta'),
        gamma: $('gamma').value === '' ? null : num('gamma'),
        theta: $('theta').value === '' ? null : num('theta'),
        vega: $('vega').value === '' ? null : num('vega'),
      },
    };
  }

  function writeGreekInputs(g) {
    $('delta').value = g.delta.toFixed(4);
    $('gamma').value = g.gamma.toFixed(5);
    $('theta').value = g.theta.toFixed(4);
    $('vega').value = g.vega.toFixed(4);
  }

  function roundStrike(price) {
    if (price < 25) return Math.round(price * 2) / 2;
    if (price < 200) return Math.round(price);
    return Math.round(price / 5) * 5;
  }

  // ------------------------- Input validation -----------------------------
  function setHint(id, text, cls = '') {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'hint' + (cls ? ' ' + cls : '');
  }
  function setInputCls(id, cls) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('warn', 'err');
    if (cls) el.classList.add(cls);
  }
  function validateInputs() {
    // Strike — check for comma in raw value (user may have pasted).
    const strikeRaw = $('strike').value;
    if (strikeRaw && /,/.test(strikeRaw)) {
      setInputCls('strike', 'err');
      setHint('strikeHint', 'Use ponto decimal (ex: 250.00) — Yahoo retorna em formato US.', 'err');
    } else {
      setInputCls('strike', '');
      setHint('strikeHint', '');
    }
    const k = num('strike'), p = num('premium');
    if (k > 0 && p > 0) {
      if (p > k * 0.20) {
        setInputCls('premium', 'err');
        setHint('premiumHint',
          `Prêmio muito alto (${((p / k) * 100).toFixed(1)}% do strike) — verifique os dados.`, 'err');
      } else {
        setInputCls('premium', '');
        setHint('premiumHint', '');
      }
    }
    const dte = num('dte');
    if (dte > 0) {
      if (dte < 7) {
        setInputCls('dte', 'warn');
        setHint('dteHint', 'Gamma risk elevado com DTE curto (<7d).', 'warn');
      } else if (dte > 60) {
        setInputCls('dte', 'warn');
        setHint('dteHint', 'Theta decay lento — considere DTE menor.', 'warn');
      } else {
        setInputCls('dte', '');
        setHint('dteHint', '');
      }
    }
  }

  // ------------------------- Smart fetch pipeline --------------------------
  async function fetchAll() {
    const sym = ($('ticker').value || '').trim().toUpperCase();
    if (!sym) {
      R.setStatus('Informe um ticker', 'err');
      return;
    }
    if (state.fetching) return;
    state.fetching = true;

    const btn = $('fetchBtn');
    btn.disabled = true;
    btn.textContent = '...';

    R.setLoader(true, ['', '', '', '']);
    R.setStatus(`Carregando ${sym}…`);

    try {
      const bundle = await API.getBundle(sym, window.currentDTE || num('dte', 30));
      const q = bundle.quote, t = bundle.technicals,
            ma = bundle.macro, nw = bundle.news;

      R.setLoader(true, [
        q ? 'ok' : 'err',
        t ? 'ok' : 'err',
        ma ? 'ok' : 'err',
        nw ? 'ok' : 'err',
      ]);

      state.live.quote = q;
      state.live.technicals = t;
      state.live.macro = ma;
      state.live.news = nw?.items || [];
      state.live.earningsRadar = bundle.earningsRadar || null;
      state.live.macroCalendar = bundle.macroCalendar || null;
      state.live.bundle = bundle;

      if (q) autoPopulateFromQuote(q);
      if (ma) {
        $('rfree').value = ma.us10y != null ? ma.us10y.toFixed(2) : $('rfree').value;
      }
      updateBEDistance();

      R.setLiveStatus({ quote: q, tech: t, macro: ma });
      R.renderNews(sym, state.live.news, state.action);

      const errs = bundle.errors || {};
      const errMsgs = Object.entries(errs).filter(([, v]) => v).map(([k]) => k);
      if (errMsgs.length) {
        R.setStatus(
          `Dados carregados (falhou: ${errMsgs.join(', ')}) · ${sym} ${
            q?.price != null ? '$' + M.fmtEu(q.price, 2) : ''
          }`,
          'warn'
        );
      } else {
        R.setStatus(
          `Dados completos · ${sym} ${
            q?.price != null ? '$' + M.fmtEu(q.price, 2) : ''
          }`
        );
      }

      recomputeGreeks();
      validateInputs();
      analyse();

      setTimeout(() => R.setLoader(false), 700);
    } catch (err) {
      R.setLoader(true, ['err', 'err', 'err', 'err']);
      R.setStatus(`Erro: ${err.message}`, 'err');
      setTimeout(() => R.setLoader(false), 2000);
    } finally {
      state.fetching = false;
      btn.disabled = false;
      btn.textContent = 'FETCH';
    }
  }

  function autoPopulateFromQuote(q) {
    if (q.price != null) {
      $('spot').value = q.price.toFixed(2);
      const curK = parseFloat($('strike').value);
      if (!isFinite(curK) || Math.abs(curK - q.price) / q.price > 0.25) {
        $('strike').value = roundStrike(q.price).toFixed(2);
      }
    }
    if (q.atmIv != null) $('iv').value = q.atmIv.toFixed(2);
    if (q.ivRank != null) $('ivRank').value = String(q.ivRank);
  }

  // ------------------------- LIMPAR (clear inputs) -------------------------
  function clearInputs() {
    $('strike').value = '';
    $('premium').value = '';
    $('dte').value = '30';
    $('contracts').value = '1';
    $('pWin').value = '';
    $('delta').value = '';
    $('gamma').value = '';
    $('theta').value = '';
    $('vega').value = '';
    setInputCls('strike', ''); setHint('strikeHint', '');
    setInputCls('premium', ''); setHint('premiumHint', '');
    setInputCls('dte', ''); setHint('dteHint', '');
    // Re-populate from live state if available (keeps market context).
    if (state.live.quote) autoPopulateFromQuote(state.live.quote);
    R.setStatus('Inputs limpos — dados de mercado preservados.');
    recomputeGreeks();
    analyse();
  }

  // ------------------------- Core analysis ---------------------------------
  function analyse() {
    console.log('[ANALYZE] Starting analysis...');
    const input = readInputs();
    const meta = M.actionMeta(input.action);
    const T = input.dte / 365;
    const sigma = input.ivPct / 100;
    const r = input.rfreePct / 100;

    const bs = M.bsGreeks({
      S: input.S, K: input.K, T, r, sigma, q: 0, type: meta.type,
    });

    const delta = input.overrides.delta ?? (meta.sign * bs.delta);
    const gamma = input.overrides.gamma ?? (meta.sign * bs.gamma);
    const theta = input.overrides.theta ?? (meta.sign * bs.theta);
    const vega  = input.overrides.vega  ?? (meta.sign * bs.vega);
    const greeks = { ...bs, delta, gamma, theta, vega };

    const contracts = input.contracts;
    const exposure = {
      deltaCash: delta * input.S * 100 * contracts,
      gammaCash: gamma * input.S * 100 * contracts,
      thetaCash: theta * 100 * contracts,
      vegaCash:  vega  * 100 * contracts,
      contracts,
    };

    const BE = M.breakeven({
      action: input.action, strike: input.K, premium: input.premium,
    });
    const premium = input.premium;

    let maxWin, maxLoss;
    switch (input.action) {
      case 'SELL_PUT':  maxWin = premium; maxLoss = Math.max(input.K - premium, 0); break;
      case 'SELL_CALL': maxWin = premium; maxLoss = Infinity; break;
      case 'BUY_PUT':   maxWin = Math.max(input.K - premium, 0); maxLoss = premium; break;
      case 'BUY_CALL':  maxWin = Infinity; maxLoss = premium; break;
    }

    const pItm = M.probItm({ S: input.S, K: input.K, T, r, sigma, q: 0, type: meta.type });
    const pProfitRaw = M.probProfit({
      action: input.action, S: input.S, K: input.K, T, r, sigma, q: 0, premium,
    });
    const pProfit = input.pWinOverride ?? pProfitRaw;

    const winW  = isFinite(maxWin)  ? maxWin  : premium * 2;
    const lossW = isFinite(maxLoss) ? maxLoss : premium * 5;
    const ev = pProfit * winW - (1 - pProfit) * lossW;

    const oneSigma  = input.S * sigma * Math.sqrt(T);
    const oneSigmaLo = input.S - oneSigma;
    const oneSigmaHi = input.S + oneSigma;
    const impliedMovePct = sigma * Math.sqrt(T) * 100;

    // ----------- Payoff chart data (expiry + today) -----------------------
    const lo = input.S * 0.7, hi = input.S * 1.3, N = 121;
    const prices = [], pnls = [], pnlsNow = [];
    const halfT = Math.max(T - Math.min(T / 2, 1 / 365), 1 / 365);
    for (let i = 0; i < N; i++) {
      const p = lo + ((hi - lo) * i) / (N - 1);
      prices.push(p);
      pnls.push(
        M.expiryPnl({ action: input.action, strike: input.K, premium, spotAtExpiry: p })
        * 100 * contracts
      );
      // "P&L hoje" — theoretical current P&L using bs at current T (not expiry).
      const optNow = M.bsPrice({
        S: p, K: input.K, T, r, sigma, q: 0, type: meta.type,
      });
      pnlsNow.push(meta.sign * (optNow - premium) * 100 * contracts);
    }

    // ----------- Scenario tables ------------------------------------------
    // Scenario table is at EXPIRY — the honest answer for premium sellers.
    // Mid-life BS prices hide the actual assignment loss until too late.
    const moves = [-0.20, -0.15, -0.10, -0.05, -0.02, 0, 0.02, 0.05, 0.10, 0.15];
    const priceRows = moves.map((m) => {
      const newSpot = input.S * (1 + m);
      const pnl = M.expiryPnl({
        action: input.action, strike: input.K, premium, spotAtExpiry: newSpot,
      }) * 100 * contracts;
      const basis = premium * 100 * contracts;
      return {
        label: `${(m * 100).toFixed(0)}%`,
        spot: newSpot, optPrice: 0, pnl,
        pnlPct: basis ? pnl / basis : 0,
        highlight: m === 0,
      };
    });
    // Always add Strike and Breakeven reference rows at expiry (T=0).
    priceRows.push({
      label: 'Strike',
      spot: input.K, optPrice: 0,
      pnl: M.expiryPnl({ action: input.action, strike: input.K, premium, spotAtExpiry: input.K }) * 100 * contracts,
      pnlPct: 0,
      isStrike: true,
    });
    priceRows.push({
      label: 'Breakeven',
      spot: BE, optPrice: 0,
      pnl: M.expiryPnl({ action: input.action, strike: input.K, premium, spotAtExpiry: BE }) * 100 * contracts,
      pnlPct: 0,
      highlight: true,
    });

    const ivShocks = [-0.5, -0.3, -0.15, 0, 0.15, 0.3, 0.5];
    const ivRows = ivShocks.map((d) => {
      const newSigma = Math.max(sigma * (1 + d), 0.01);
      const newOpt = M.bsPrice({
        S: input.S, K: input.K, T, r, sigma: newSigma, q: 0, type: meta.type,
      });
      const pnl = meta.sign * (newOpt - premium) * 100 * contracts;
      return { delta: d, newIv: newSigma, optPrice: newOpt, pnl, highlight: d === 0 };
    });

    // Time decay: P&L at current spot as a function of days remaining.
    // Uses BS to price option at progressively shorter T, keeping spot fixed.
    const timeRows = [];
    if (input.dte > 0) {
      const stops = [0, Math.round(input.dte * 0.25), Math.round(input.dte * 0.5),
        Math.round(input.dte * 0.75), input.dte - 1, input.dte];
      const seen = new Set();
      stops.forEach((elapsed) => {
        if (elapsed < 0 || elapsed > input.dte || seen.has(elapsed)) return;
        seen.add(elapsed);
        const daysLeft = input.dte - elapsed;
        const Tnow = Math.max(daysLeft / 365, 1 / 365);
        const optNow = M.bsPrice({
          S: input.S, K: input.K, T: Tnow, r, sigma, q: 0, type: meta.type,
        });
        const pnl = meta.sign * (optNow - premium) * 100 * contracts;
        timeRows.push({ label: `Dia ${elapsed} de ${input.dte}`, pnl });
      });
    }

    // ----------- Score + breakdown ----------------------------------------
    const breakdown = M.tradeScoreBreakdown({
      action: input.action,
      pProfit,
      ivRank: input.ivRank,
      maxWin, maxLoss,
      dte: input.dte,
      theta, vega,
      daysToEarnings: state.live.quote?.daysToEarnings ?? null,
      contractDte: input.dte,
      vix: state.live.macro?.vix ?? null,
      trend: state.live.technicals?.trend ?? null,
      rsi: state.live.technicals?.rsi ?? null,
    });
    const score = breakdown.score;
    const verdict = M.verdictFromScore(score);

    // ----------- Kelly -----------------------------------------------------
    const kellyFull = (() => {
      if (!isFinite(maxWin) || !isFinite(maxLoss) || maxLoss <= 0) return 0;
      const b = maxWin / maxLoss, q = 1 - pProfit;
      return Math.max(pProfit - q / b, 0);
    })();
    const applied = M.kellyFraction({
      pWin: pProfit,
      winAmount: isFinite(maxWin) ? maxWin : premium,
      lossAmount: isFinite(maxLoss) ? maxLoss : premium * 5,
      fraction: input.kFrac, cap: input.kCap,
    });
    const capital = applied * input.account;
    const riskPerContract = (isFinite(maxLoss) ? maxLoss : premium * 5) * 100;
    const suggestedContracts = riskPerContract > 0
      ? Math.max(Math.floor(capital / riskPerContract), 0) : 0;
    const totalRisk = suggestedContracts * riskPerContract;

    const kellyData = {
      pWin: pProfit,
      winAmount: isFinite(maxWin) ? maxWin * 100 : Infinity,
      lossAmount: isFinite(maxLoss) ? maxLoss * 100 : Infinity,
      b: isFinite(maxWin) && isFinite(maxLoss) && maxLoss > 0 ? maxWin / maxLoss : 0,
      kellyFull, fraction: input.kFrac,
      kellyFractional: kellyFull * input.kFrac,
      cap: input.kCap, applied,
      account: input.account, capital,
      contracts: suggestedContracts, totalRisk,
    };

    const premAnnPct = premium > 0 && input.K > 0 && input.dte > 0
      ? (premium / input.K) * (365 / input.dte) * 100
      : 0;

    console.log('[ANALYZE] Quant done, score:', score);

    const summary = buildSummary({ input, meta, BE, pProfit, ev, score, verdict });

    // ----------- Risk simulator rows ("what if ativo cai X%") -------------
    const riskSimRows = buildRiskSimRows({
      action: input.action, meta, S: input.S, K: input.K, premium, contracts, BE,
    });

    // Persist analysis BEFORE renders so the AI verdict still works even if
    // a downstream renderer throws on unexpected input.
    state.lastAnalysis = {
      input, meta, greeks, exposure, BE,
      pProfit, pItm, ev, score, verdict, kellyData,
      maxWin, maxLoss, breakdown,
      premAnnPct, impliedMovePct,
    };
    try {
      window.lastAnalysisPrompt = API.buildPrompt(
        buildAiContract(state.lastAnalysis),
        buildAiQuant(state.lastAnalysis),
        buildAiLive(state.live.quote),
        buildAiTech(state.live.technicals),
        buildAiMacro(state.live.macro),
        state.live.news || []
      );
    } catch (err) {
      console.warn('[ANALYZE] prompt build failed:', err.message);
    }

    // ----------- Render ---------------------------------------------------
    R.renderScore({ score, verdict, summary, greeks });
    R.renderScoreBreakdown(breakdown.factors);
    R.renderMetrics({
      action: input.action,
      actionLabel: meta.label,
      S: input.S, K: input.K, premium,
      breakeven: BE,
      beVsSpotPct: (BE - input.S) / input.S,
      dte: input.dte, ivPct: input.ivPct, ivRank: input.ivRank,
      maxWin: isFinite(maxWin) ? maxWin * 100 * contracts : Infinity,
      maxLoss: isFinite(maxLoss) ? maxLoss * 100 * contracts : Infinity,
      creditDebit: meta.side === 'short' ? 'Crédito' : 'Débito',
      premAnn: premAnnPct,
      bsTheoretical: bs.price,
    });
    R.renderProbs({
      pProfit, pItm,
      ev: ev * 100 * contracts,
      oneSigma, oneSigmaLo, oneSigmaHi,
      impliedMovePct,
    });
    R.renderPayoff({
      prices, pnls, pnlsNow,
      breakeven: BE, spot: input.S, strike: input.K,
    });
    R.renderGreeks(greeks, exposure);
    R.renderScenarios({
      priceRows, ivRows, timeRows,
      context: {
        breakeven: BE,
        maxProfit: isFinite(maxWin) ? maxWin * 100 * contracts : Infinity,
        maxLoss: isFinite(maxLoss) ? maxLoss * 100 * contracts : Infinity,
        strike: input.K,
        action: input.action,
      },
      range: {
        lo: oneSigmaLo,
        hi: oneSigmaHi,
        breakeven: BE,
        dte: input.dte,
      },
    });
    R.renderKelly(kellyData);
    R.renderStopLoss({
      action: input.action, strike: input.K, premium,
      support: state.live.technicals?.support ?? null,
    });
    R.renderRiskSim(riskSimRows, input.account, {
      action: input.action,
      premium,
      K: input.K,
      contracts,
      hardCap: kellyData.totalRisk,
    });
    R.renderMercado({
      macro: state.live.macro,
      tech: state.live.technicals,
      quote: state.live.quote,
      contract: { dte: input.dte, ivPct: input.ivPct, S: input.S, K: input.K },
      action: input.action,
      earningsRadar: state.live.earningsRadar,
      macroCalendar: state.live.macroCalendar,
    });
    R.renderAlerts({
      action: input.action,
      dte: input.dte,
      ivRank: input.ivRank,
      distBEPct: ((BE - input.S) / input.S) * 100,
      daysToEarnings: state.live.quote?.daysToEarnings ?? null,
      nextFOMC: state.live.macro?.nextFOMC ?? null,
      vix: state.live.macro?.vix ?? null,
      score,
      impliedMovePct,
      premAnn: premAnnPct,
      rsi: state.live.technicals?.rsi ?? null,
    });

    R.setStatus(
      `ANÁLISE OK · ${meta.label} ${input.ticker || ''} ${input.K} · Score ${score}`
    );

    // Portfolio mode: refresh margin tab + status rows using latest analysis.
    try { updatePortfolioMetrics(); } catch (_) { /* noop */ }
  }

  // All P&L values here are AT EXPIRY — the only honest answer for a short-put
  // style risk simulator. Mid-life BS values gave deceptively small losses.
  function buildRiskSimRows({ action, meta, S, K, premium, contracts, BE }) {
    if (!isFinite(S) || !isFinite(K) || !isFinite(premium) || premium <= 0) return [];
    const moves = [-0.30, -0.25, -0.20, -0.15, -0.10, -0.05, -0.02, 0, 0.02, 0.05, 0.10, 0.15, 0.20];
    const rows = moves.map((m) => {
      const spot = S * (1 + m);
      const pnl = M.expiryPnl({ action, strike: K, premium, spotAtExpiry: spot }) * 100 * contracts;
      const sign = m > 0 ? '+' : m === 0 ? '' : '';
      const label = m === 0 ? 'Spot (0%)' : `${sign}${(m * 100).toFixed(0)}%`;
      return { label, spot, pnl, move: m };
    });
    // Also include the breakeven and strike as explicit reference rows.
    rows.push({
      label: 'Breakeven',
      spot: BE,
      pnl: M.expiryPnl({ action, strike: K, premium, spotAtExpiry: BE }) * 100 * contracts,
      breakeven: true,
    });
    rows.push({
      label: 'Strike',
      spot: K,
      pnl: M.expiryPnl({ action, strike: K, premium, spotAtExpiry: K }) * 100 * contracts,
      strike: true,
    });
    return rows;
  }

  function buildSummary({ input, meta, BE, pProfit, ev, score, verdict }) {
    const bePct = ((BE - input.S) / input.S) * 100;
    const bePctStr = (bePct >= 0 ? '+' : '') + M.fmtEu(bePct, 2) + '%';
    return `
      <strong>${meta.label}</strong>
      <span class="pill">${input.ticker || '—'}</span>
      <span class="pill">K ${M.fmtEu(input.K, 2)}</span>
      <span class="pill">${input.dte}d</span>
      <span class="pill">IV ${M.fmtEu(input.ivPct, 1)}%</span>
      <span class="pill">IVR ${Math.round(input.ivRank)}</span>
      <br/>
      Breakeven <strong>$${M.fmtEu(BE, 2)}</strong> (${bePctStr})
      · P(Lucro) <strong>${M.fmtEu(pProfit * 100, 1)}%</strong>
      · EV/contrato <strong>${M.fmtCur(ev * 100)}</strong>
      · Score <strong>${score}</strong> (${verdict.label})
    `;
  }

  // ------------------------- Greeks recompute ------------------------------
  function recomputeGreeks() {
    const input = readInputs();
    const meta = M.actionMeta(input.action);
    const g = M.bsGreeks({
      S: input.S, K: input.K,
      T: Math.max(input.dte, 0) / 365,
      r: input.rfreePct / 100,
      sigma: input.ivPct / 100,
      q: 0, type: meta.type,
    });
    writeGreekInputs({
      delta: meta.sign * g.delta, gamma: meta.sign * g.gamma,
      theta: meta.sign * g.theta, vega: meta.sign * g.vega,
    });
  }

  async function refreshMarket() {
    try {
      const m = await API.getMarket();
      R.renderMarketStrip(m.quotes || [], m.timestamp);
    } catch (_) { /* silent */ }
  }

  // ------------------------- AI verdict ------------------------------------
  function buildAiContract(a) {
    return {
      action: a.meta.label, ticker: a.input.ticker,
      spot: a.input.S, strike: a.input.K,
      premium: a.input.premium, dte: a.input.dte, qty: a.input.contracts,
      iv: a.input.ivPct, ivr: a.input.ivRank,
    };
  }
  function buildAiQuant(a) {
    return {
      breakeven: a.BE != null ? +a.BE.toFixed(2) : null,
      distBE: a.input.S ? +(((a.BE - a.input.S) / a.input.S) * 100).toFixed(2) : null,
      maxProfit: isFinite(a.maxWin) ? `$${M.fmtEu(a.maxWin * 100 * a.input.contracts, 2)}` : 'Ilimitado',
      maxLoss: isFinite(a.maxLoss) ? `$${M.fmtEu(a.maxLoss * 100 * a.input.contracts, 2)}` : 'Ilimitado',
      premAnn: +(a.premAnnPct ?? 0).toFixed(2),
      delta: +a.greeks.delta.toFixed(4),
      gamma: +a.greeks.gamma.toFixed(5),
      thetaDay: +a.greeks.theta.toFixed(4),
      vega: +a.greeks.vega.toFixed(4),
      impliedMove: +a.impliedMovePct.toFixed(2),
      kellyEur: +(a.kellyData.capital ?? 0).toFixed(2),
      contracts: a.kellyData.contracts,
      ev: `$${M.fmtEu(a.ev * 100 * a.input.contracts, 2)}`,
      score: a.score,
    };
  }
  function buildAiLive(quote) {
    if (!quote) return {};
    return {
      price: quote.price != null ? +quote.price.toFixed(2) : null,
      changePct: quote.changePct != null ? +quote.changePct.toFixed(2) : null,
      low52: quote.fiftyTwoLow, high52: quote.fiftyTwoHigh,
      beta: quote.beta, pe: quote.pe,
      marketCap: quote.marketCap != null ? M.fmtBigCur(quote.marketCap, '$') : null,
      realizedVol: quote.realizedVol,
      nextEarnings: quote.nextEarnings,
      daysToEarnings: quote.daysToEarnings,
    };
  }
  function buildAiTech(t) {
    if (!t) return { trend: null, rsi: null, mom5d: null, mom20d: null,
      vsS20: null, vsS50: null, atr: null, support: null, resistance: null,
      volRatio: null, bbPosition: null };
    return {
      trend: t.trend, rsi: t.rsi,
      mom5d: t.mom5d, mom20d: t.mom20d,
      vsS20: t.vsSma20, vsS50: t.vsSma50,
      atr: t.atrPct, support: t.support, resistance: t.resistance,
      volRatio: t.volRatio, bbPosition: t.bbPosition,
    };
  }
  function buildAiMacro(m) {
    if (!m) return { vix: null, vixChange5d: null, us10y: null, dxy: null,
      nextFOMC: { date: null, daysUntil: null },
      nextECB:  { date: null, daysUntil: null } };
    return {
      vix: m.vix, vixChange5d: m.vixChange5d,
      us10y: m.us10y, dxy: m.dxy,
      nextFOMC: m.nextFOMC || { date: null, daysUntil: null },
      nextECB:  m.nextECB  || { date: null, daysUntil: null },
    };
  }

  async function generateAiVerdict() {
    const a = state.lastAnalysis;
    if (!a) {
      R.setAi('Analise uma posição antes de gerar o veredito.');
      return;
    }
    const contract = buildAiContract(a);
    const quant = buildAiQuant(a);
    const live  = buildAiLive(state.live.quote);
    const tech  = buildAiTech(state.live.technicals);
    const macro = buildAiMacro(state.live.macro);
    const news  = state.live.news || [];
    const prompt = API.buildPrompt(contract, quant, live, tech, macro, news);

    const system =
      'Você é o co-gestor de portfólio de um hedge fund europeu. ' +
      'Responda em português do Brasil, direto e sem preâmbulos. ' +
      'Siga EXATAMENTE a estrutura pedida pelo usuário (VEREDICTO, EDGE, ' +
      'RISCOS, MACRO, TÉCNICO, GESTÃO ATIVA, SIZING). Zero disclaimers ' +
      'genéricos de "não é recomendação".';

    if (state.aiStream) {
      state.aiStream.abort();
      state.aiStream = null;
    }

    let buf = '';
    R.setAi('', { streaming: true });
    $('aiRunBtn').disabled = true;
    $('aiStopBtn').disabled = false;
    R.setStatus('Streaming IA…');

    const stream = API.streamAi({
      system,
      messages: [{ role: 'user', content: prompt }],
      onDelta: (text) => { buf += text; R.setAi(buf, { streaming: true }); },
      onDone: () => {
        R.setAi(buf || '(sem resposta)');
        $('aiRunBtn').disabled = false;
        $('aiStopBtn').disabled = true;
        state.aiStream = null;
        R.setStatus('IA OK');
      },
      onError: (err) => {
        R.setAi(
          (buf ? buf + '\n\n' : '') +
            `[erro de IA] ${err.message}\nVerifique se ANTHROPIC_API_KEY está definido no .env.`
        );
        $('aiRunBtn').disabled = false;
        $('aiStopBtn').disabled = true;
        state.aiStream = null;
        R.setStatus(`IA erro: ${err.message}`, 'err');
      },
    });
    state.aiStream = stream;
  }

  function stopAi() {
    if (state.aiStream) { state.aiStream.abort(); state.aiStream = null; }
    $('aiRunBtn').disabled = false;
    $('aiStopBtn').disabled = true;
  }

  // ------------------------- Wiring ----------------------------------------
  function wireActionButtons() {
    const container = $('actionSelect');
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      state.action = btn.dataset.action;
      container.querySelectorAll('button')
        .forEach((b) => b.classList.toggle('active', b === btn));
      updateBEDistance();
      recomputeGreeks();
      analyse();
    });
  }

  function wireTabs() {
    const tabs = $('tabs');
    tabs.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab]');
      if (!btn) return;
      tabs.querySelectorAll('button')
        .forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`);
      });
      // Charts need to be (re)sized after the panel becomes visible,
      // otherwise Chart.js measures a 0×0 canvas.
      if (btn.dataset.tab === 'mercado' && state.live.technicals) {
        setTimeout(() => {
          try {
            R.renderTechnicalCharts(state.live.technicals, state.action);
          } catch (err) { console.warn('[CHARTS] render failed:', err); }
        }, 50);
      }
      if (btn.dataset.tab === 'margem') {
        try { updatePortfolioMetrics(); } catch (_) { /* noop */ }
      }
    });
  }

  function wireInputs() {
    const greekRecompute = ['spot', 'strike', 'dte', 'iv', 'rfree'];
    const autoIds = [
      'spot', 'strike', 'premium', 'dte', 'iv', 'ivRank', 'rfree',
      'contracts', 'pWin', 'account', 'kFrac', 'kCap',
    ];

    // Debounced recompute — fires 800ms after user stops typing.
    const debouncedRecalc = debounce((id) => {
      validateInputs();
      if (greekRecompute.includes(id)) recomputeGreeks();
      analyse();
    }, DEBOUNCE_MS);

    const BE_IDS = new Set(['spot', 'strike', 'premium']);
    autoIds.forEach((id) => {
      const el = $(id);
      if (!el) return;
      // Instant feedback on `change` (blur/enter).
      el.addEventListener('change', () => {
        if (BE_IDS.has(id)) updateBEDistance();
        validateInputs();
        if (greekRecompute.includes(id)) recomputeGreeks();
        analyse();
      });
      // Debounced feedback on every keystroke.
      el.addEventListener('input', () => {
        if (BE_IDS.has(id)) updateBEDistance();
        debouncedRecalc(id);
      });
    });
    ['delta', 'gamma', 'theta', 'vega'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('change', () => analyse());
      el.addEventListener('input', debounce(() => analyse(), DEBOUNCE_MS));
    });
    $('ticker').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') fetchAll();
    });
  }

  function wireButtons() {
    $('fetchBtn').addEventListener('click', fetchAll);
    // analyzeBtn / aiRunBtn use inline onclick handlers to the global
    // window.runAnalysis / window.triggerAIVerdict (see index.html) so we
    // do NOT register duplicate listeners here.
    $('clearBtn').addEventListener('click', clearInputs);
    $('aiStopBtn').addEventListener('click', stopAi);
  }

  // --------------------------- Timeframe selector --------------------------
  // Loads /api/chart for the active range and reshapes it into the format
  // renderTechnicalCharts expects, without touching the technicals cache.
  let currentRange = '3mo';
  async function loadChartRange(range) {
    const ticker = ($('ticker').value || '').trim().toUpperCase();
    if (!ticker) return;
    try {
      R.setStatus(`Carregando ${range.toUpperCase()}…`);
      const data = await API.getChart(ticker, range);
      if (!data || !Array.isArray(data.series) || data.series.length === 0) {
        R.setStatus('Sem dados para este timeframe.');
        return;
      }
      // Reshape {t,c,v,sma20,sma50} → parallel arrays consumed by render.
      const series = data.series.map((d) => {
        const date = new Date(d.t).toISOString().slice(0, 10);
        return {
          date,
          close: d.c,
          high: d.c,
          low: d.c,
          volume: d.v || 0,
          sma20: d.sma20,
          sma50: d.sma50,
          rsi: null, // RSI left blank on custom ranges — shown via full technicals
          up: true,
        };
      });
      // Colour volume bars based on intraday direction (close vs prev close).
      for (let i = 1; i < series.length; i++) {
        series[i].up = series[i].close >= series[i - 1].close;
      }
      const tech = {
        series,
        priceSeries: series.map((d) => ({ date: d.date, close: d.close, high: d.close, low: d.close })),
        rsiSeries: series.map((d) => ({ date: d.date, rsi: d.rsi })),
        volumeSeries: series.map((d) => ({ date: d.date, volume: d.volume, isGreen: d.up })),
        smaSeries: series.map((d) => ({ date: d.date, sma20: d.sma20, sma50: d.sma50 })),
      };
      R.renderTechnicalCharts(tech, state.action);
      R.setStatus(`Timeframe ${range.toUpperCase()} carregado.`);
    } catch (err) {
      console.error('[chart]', err);
      R.setStatus(`Erro ao carregar ${range.toUpperCase()}.`);
    }
  }

  function wireTimeframe() {
    const bar = document.getElementById('tfBar');
    if (!bar) return;
    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-range]');
      if (!btn) return;
      const range = btn.dataset.range;
      if (range === currentRange) return;
      currentRange = range;
      bar.querySelectorAll('button').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      loadChartRange(range);
    });
  }

  // ------------------------- Expiry date picker helper ---------------------
  // Computes the DTE from the <input type="date" id="expiryDate"> field and
  // keeps the hidden/plain #dte input in sync so every other code path still
  // reads the same value via $('dte').
  function calcDTE() {
    const expEl = $('expiryDate');
    if (!expEl) return;
    const expiry = expEl.value;
    if (!expiry) return;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const exp = new Date(expiry + 'T00:00:00');
    const dte = Math.ceil((exp - today) / (1000 * 60 * 60 * 24));
    const disp = $('dteDisplay');
    if (disp) {
      disp.textContent = dte > 0 ? `${dte} dias até vencimento` : 'Data inválida';
    }
    window.currentDTE = dte > 0 ? dte : 1;
    const dteInput = $('dte');
    if (dteInput) dteInput.value = String(window.currentDTE);
    // Re-run analysis so downstream widgets reflect the new DTE.
    try { recomputeGreeks(); analyse(); } catch (_) { /* ignore */ }
  }
  window.calcDTE = calcDTE;

  // ------------------------- Breakeven distance (status strip) -------------
  // Lightweight helper wired to strike/premium/spot inputs so the user sees
  // an instant margin-of-safety readout even before clicking ANALISAR.
  // ------------------------- Portfolio mode -------------------------------
  // Two modes are available:
  //   'analysis'  → default; classic pre-trade analysis workflow.
  //   'portfolio' → position already open at IBKR; user enters entry
  //                 premium, account NLV/margin/excess so we can show P&L,
  //                 margin usage and a broker-style stress test.
  window.positionMode = window.positionMode || 'analysis';
  window.ibkrData = window.ibkrData || null;

  function setMode(mode) {
    if (mode !== 'portfolio') mode = 'analysis';
    window.positionMode = mode;
    const a = $('btnAnalysis'), p = $('btnPortfolio');
    if (a) a.classList.toggle('active', mode === 'analysis');
    if (p) p.classList.toggle('active', mode === 'portfolio');
    const pf = $('portfolioFields');
    if (pf) pf.style.display = mode === 'portfolio' ? 'block' : 'none';
    const grid = document.querySelector('.status-grid');
    if (grid) grid.classList.toggle('portfolio-on', mode === 'portfolio');
    updatePortfolioMetrics();
  }
  window.setMode = setMode;

  function fmtEurAuto(x) {
    if (!isFinite(x)) return '—';
    return '€' + M.fmtEu(x, 2);
  }
  function fmtUsdAuto(x) {
    if (!isFinite(x)) return '—';
    return (x < 0 ? '-$' : '$') + M.fmtEu(Math.abs(x), 2);
  }

  function readIbkr() {
    const nlv = parseFloat($('acctNLV')?.value) || 0;
    const margin = parseFloat($('acctMargin')?.value) || 0;
    const excess = parseFloat($('acctExcess')?.value) || 0;
    const posMargin = parseFloat($('posMargin')?.value) || 0;
    const entryPrem = parseFloat($('entryPremium')?.value) || 0;
    const entryDate = $('entryDate')?.value || '';
    return { nlv, margin, excess, posMargin, entryPrem, entryDate };
  }

  function computePortfolioCtx() {
    const ibkr = readIbkr();
    const inp = readInputs();
    const qty = inp.contracts || 1;
    const marketPrem = inp.premium;
    const entryBasis = ibkr.entryPrem * 100 * qty;
    const marketValue = marketPrem * 100 * qty;
    const unrealizedPnL = ibkr.entryPrem > 0 ? entryBasis - marketValue : 0;
    const pctCaptured = entryBasis > 0 ? (unrealizedPnL / entryBasis) * 100 : 0;
    let daysHeld = 0;
    if (ibkr.entryDate) {
      const d0 = new Date(ibkr.entryDate + 'T00:00:00');
      if (isFinite(d0.getTime())) {
        daysHeld = Math.max(0, Math.floor((Date.now() - d0.getTime()) / 86400000));
      }
    }
    return {
      ibkr, inp, qty,
      entryBasis, marketValue, unrealizedPnL, pctCaptured,
      daysHeld, daysRemaining: inp.dte,
    };
  }

  function renderStatusPortfolioRows(ctx) {
    if (window.positionMode !== 'portfolio') return;
    const { ibkr, unrealizedPnL, pctCaptured, daysHeld } = ctx;
    const setText = (id, txt, cls) => {
      const el = $(id); if (!el) return;
      el.textContent = txt;
      el.className = 'v portfolio-row' + (cls ? ' ' + cls : '');
    };
    if (ibkr.entryPrem > 0) {
      setText('psEntry', fmtUsdAuto(ibkr.entryPrem * 100 * ctx.qty));
      const cls = unrealizedPnL > 0 ? 'up' : unrealizedPnL < 0 ? 'down' : '';
      const sign = unrealizedPnL >= 0 ? '+' : '';
      setText('psPnl', `${sign}${fmtUsdAuto(unrealizedPnL)}`, cls);
      const capCls = pctCaptured >= 50 ? 'up' : pctCaptured >= 25 ? '' : 'warn';
      setText('psCaptured', `${M.fmtEu(pctCaptured, 1)}%`, capCls);
      setText('psDays', ibkr.entryDate ? `${daysHeld}d` : '—');
    } else {
      setText('psEntry', '—');
      setText('psPnl', '—');
      setText('psCaptured', '—');
      setText('psDays', '—');
    }
    if (ibkr.nlv > 0 && ibkr.posMargin > 0) {
      const pct = (ibkr.posMargin / ibkr.nlv) * 100;
      setText('psMargin', `${fmtEurAuto(ibkr.posMargin)} (${M.fmtEu(pct, 1)}%)`);
    } else {
      setText('psMargin', '—');
    }
    if (ibkr.nlv > 0 && ibkr.excess > 0) {
      const pct = (ibkr.excess / ibkr.nlv) * 100;
      const cls = pct > 40 ? 'up' : pct > 20 ? '' : 'down';
      setText('psExcess', `${fmtEurAuto(ibkr.excess)} (${M.fmtEu(pct, 1)}%)`, cls);
    } else {
      setText('psExcess', '—');
    }
  }

  function updatePortfolioMetrics() {
    if (window.positionMode !== 'portfolio') {
      // In analysis mode, ensure margem tab shows the placeholder.
      const box = $('margemContent');
      if (box && !box.querySelector('.margem-placeholder')) {
        box.innerHTML =
          '<div class="margem-placeholder">Mude para modo <strong style="color:var(--blue)">Em Carteira</strong> e preencha os dados do IBKR (NLV, margem, excess, prêmio de entrada) para ver a análise de margem.</div>';
      }
      return;
    }
    const ctx = computePortfolioCtx();
    window.ibkrData = ctx.ibkr;
    renderStatusPortfolioRows(ctx);
    try {
      if (R && typeof R.renderMarginTab === 'function') R.renderMarginTab(ctx);
    } catch (err) {
      console.warn('[PORTFOLIO] renderMarginTab failed:', err);
    }
  }
  window.updatePortfolioMetrics = updatePortfolioMetrics;

  function updateBEDistance() {
    const spot = parseFloat($('spot')?.value);
    const strike = parseFloat($('strike')?.value);
    const premium = parseFloat($('premium')?.value);
    const action = state.action || 'SELL_PUT';
    const beValEl = $('beValueCell');
    const beDistEl = $('beDistCell');
    if (!beValEl || !beDistEl) return;
    if (!isFinite(spot) || !isFinite(strike) || !isFinite(premium) || spot <= 0) {
      beValEl.textContent = '—';
      beDistEl.textContent = '—';
      beDistEl.className = 'v';
      return;
    }
    let be, distPct;
    if (action === 'SELL_PUT' || action === 'BUY_PUT') {
      be = strike - premium;
      distPct = ((spot - be) / spot) * 100;
    } else {
      be = strike + premium;
      distPct = ((be - spot) / spot) * 100;
    }
    const cls = distPct > 5 ? 'up' : distPct > 2 ? 'warn' : 'down';
    const verdict = distPct > 10 ? 'SEGURO' : distPct > 5 ? 'OK' : distPct > 2 ? 'APERTADO' : 'RISCO';
    beValEl.textContent = `$${M.fmtEu(be, 2)}`;
    beValEl.className = 'v';
    beDistEl.innerHTML = `${M.fmtEu(distPct, 1)}% <span style="font-size:9px;opacity:.7">${verdict}</span>`;
    beDistEl.className = 'v ' + cls;
  }
  window.updateBEDistance = updateBEDistance;

  function setDefaultExpiry() {
    const expEl = $('expiryDate');
    if (!expEl) return;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    expEl.min = today.toISOString().split('T')[0];
    if (!expEl.value) {
      const d = new Date(today);
      d.setDate(d.getDate() + 30);
      expEl.value = d.toISOString().split('T')[0];
    }
    calcDTE();
  }

  function triggerAIVerdict() {
    // If we already have a completed analysis, stream immediately.
    if (state.lastAnalysis) {
      generateAiVerdict();
      return;
    }
    // Auto-run analysis if mandatory fields are populated, then stream.
    const strike = parseFloat($('strike')?.value);
    const premium = parseFloat($('premium')?.value);
    const spot = parseFloat($('spot')?.value);
    if (isFinite(strike) && isFinite(premium) && isFinite(spot)) {
      try {
        recomputeGreeks();
        validateInputs();
        analyse();
      } catch (err) {
        console.error('[AI] auto-analyse failed:', err);
      }
      if (state.lastAnalysis) { generateAiVerdict(); return; }
    }
    R.setAi('Execute ANALISAR primeiro — depois clique em Gerar veredito.');
  }
  window.triggerAIVerdict = triggerAIVerdict;

  // Low-level stream helper: accepts a raw prompt string and streams the AI
  // response into #aiBox. Exposed for ad-hoc callers (e.g. external scripts
  // or tests). The normal code path is `generateAiVerdict()` → `API.streamAi`.
  async function streamAIVerdict(prompt) {
    if (!prompt) { R.setAi('Prompt vazio.'); return; }
    console.log('[AI] streamAIVerdict prompt length:', prompt.length);
    let buf = '';
    R.setAi('', { streaming: true });
    $('aiRunBtn') && ($('aiRunBtn').disabled = true);
    $('aiStopBtn') && ($('aiStopBtn').disabled = false);
    const stream = API.streamAi({
      messages: [{ role: 'user', content: prompt }],
      onDelta: (t) => { buf += t; R.setAi(buf, { streaming: true }); },
      onDone: () => {
        R.setAi(buf || '(sem resposta)');
        $('aiRunBtn') && ($('aiRunBtn').disabled = false);
        $('aiStopBtn') && ($('aiStopBtn').disabled = true);
      },
      onError: (err) => {
        R.setAi((buf ? buf + '\n\n' : '') + `[erro de IA] ${err.message}`);
        $('aiRunBtn') && ($('aiRunBtn').disabled = false);
        $('aiStopBtn') && ($('aiStopBtn').disabled = true);
      },
    });
    state.aiStream = stream;
  }
  window.streamAIVerdict = streamAIVerdict;

  window.runAnalysis = async function runAnalysis() {
    console.log('[ANALYZE] runAnalysis() invoked');
    const btn = $('analyzeBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Calculando...'; }
    try {
      recomputeGreeks();
      validateInputs();
      analyse();
      // Switch to QUANT tab so the results are immediately visible.
      const qBtn = document.querySelector('#tabs button[data-tab="quant"]');
      if (qBtn) qBtn.click();
      console.log('[ANALYZE] Complete');
    } catch (err) {
      console.error('[ANALYZE] failed:', err);
      R.setStatus(`Erro na análise: ${err.message}`, 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '⚡ ANALISAR'; }
    }
  };

  function startClock() {
    const el = document.getElementById('clock');
    const tick = () => {
      const d = new Date();
      el.textContent = d.toLocaleTimeString([], {
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
    };
    tick();
    setInterval(tick, 1000);
  }

  // ------------------------- Bootstrap -------------------------------------
  function init() {
    wireActionButtons();
    wireTabs();
    wireInputs();
    wireButtons();
    wireTimeframe();
    startClock();
    setDefaultExpiry();
    const expEl = $('expiryDate');
    if (expEl) expEl.addEventListener('change', calcDTE);
    validateInputs();
    recomputeGreeks();
    analyse();
    updateBEDistance();
    refreshMarket();
    setInterval(refreshMarket, 60_000);

    API.getMacro().then((m) => {
      state.live.macro = m;
      R.setLiveStatus({ quote: null, tech: null, macro: m });
      R.renderMercado({
        macro: m, tech: null, quote: null,
        contract: { dte: 30 }, action: state.action,
      });
    }).catch(() => {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
