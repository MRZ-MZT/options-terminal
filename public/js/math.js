// ============================================================================
// math.js — Black-Scholes-Merton pricing, Greeks, and helpers.
// Exposed on window.OT_MATH.
// ============================================================================
(function () {
  'use strict';

  // Abramowitz & Stegun 26.2.17 — standard normal CDF, |err| < 7.5e-8
  function normCdf(x) {
    const a1 = 0.254829592;
    const a2 = -0.284496736;
    const a3 = 1.421413741;
    const a4 = -1.453152027;
    const a5 = 1.061405429;
    const p = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x) / Math.SQRT2;
    const t = 1.0 / (1.0 + p * ax);
    const y =
      1.0 -
      ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
    return 0.5 * (1.0 + sign * y);
  }

  function normPdf(x) {
    return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  }

  // S: spot, K: strike, T: years, r: risk-free (decimal), sigma: IV (decimal),
  // q: continuous dividend yield (decimal). type: 'call' | 'put'
  function bsPrice({ S, K, T, r = 0, sigma, q = 0, type = 'call' }) {
    if (T <= 0) {
      const intrinsic =
        type === 'call' ? Math.max(S - K, 0) : Math.max(K - S, 0);
      return intrinsic;
    }
    if (sigma <= 0) {
      const fwd = S * Math.exp((r - q) * T);
      const intrinsic =
        type === 'call'
          ? Math.max(fwd - K, 0) * Math.exp(-r * T)
          : Math.max(K - fwd, 0) * Math.exp(-r * T);
      return intrinsic;
    }
    const sqrtT = Math.sqrt(T);
    const d1 =
      (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    if (type === 'call') {
      return (
        S * Math.exp(-q * T) * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2)
      );
    }
    return (
      K * Math.exp(-r * T) * normCdf(-d2) -
      S * Math.exp(-q * T) * normCdf(-d1)
    );
  }

  // Returns { price, delta, gamma, theta, vega, rho, d1, d2 }
  // theta is per-day, vega is per +1 vol pt (0.01), rho is per +1% rate (0.01)
  function bsGreeks({ S, K, T, r = 0, sigma, q = 0, type = 'call' }) {
    if (T <= 0 || sigma <= 0) {
      return {
        price: bsPrice({ S, K, T, r, sigma, q, type }),
        delta: type === 'call' ? (S > K ? 1 : 0) : S < K ? -1 : 0,
        gamma: 0,
        theta: 0,
        vega: 0,
        rho: 0,
        d1: 0,
        d2: 0,
      };
    }
    const sqrtT = Math.sqrt(T);
    const d1 =
      (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    const pdfD1 = normPdf(d1);
    const discR = Math.exp(-r * T);
    const discQ = Math.exp(-q * T);

    const price = bsPrice({ S, K, T, r, sigma, q, type });

    let delta;
    if (type === 'call') delta = discQ * normCdf(d1);
    else delta = discQ * (normCdf(d1) - 1);

    const gamma = (discQ * pdfD1) / (S * sigma * sqrtT);

    // Theta per year then /365
    let thetaYear;
    const term1 = -(S * discQ * pdfD1 * sigma) / (2 * sqrtT);
    if (type === 'call') {
      thetaYear =
        term1 -
        r * K * discR * normCdf(d2) +
        q * S * discQ * normCdf(d1);
    } else {
      thetaYear =
        term1 +
        r * K * discR * normCdf(-d2) -
        q * S * discQ * normCdf(-d1);
    }
    const theta = thetaYear / 365;

    // Vega per +1% vol (i.e. 0.01 of sigma)
    const vega = (S * discQ * pdfD1 * sqrtT) / 100;

    let rho;
    if (type === 'call') rho = (K * T * discR * normCdf(d2)) / 100;
    else rho = (-K * T * discR * normCdf(-d2)) / 100;

    return { price, delta, gamma, theta, vega, rho, d1, d2 };
  }

  // Lognormal probability that underlying is ITM at expiry, under risk-neutral
  // measure is N(d2) for calls, N(-d2) for puts. "Real-world" uses drift ~ 0
  // by default; we expose the risk-neutral version which is standard for
  // P(ITM) displays.
  function probItm({ S, K, T, r = 0, sigma, q = 0, type = 'call' }) {
    if (sigma <= 0 || T <= 0) {
      if (type === 'call') return S > K ? 1 : 0;
      return S < K ? 1 : 0;
    }
    const sqrtT = Math.sqrt(T);
    const d2 =
      (Math.log(S / K) + (r - q - 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    return type === 'call' ? normCdf(d2) : normCdf(-d2);
  }

  // Breakeven for single-leg positions
  function breakeven({ action, strike, premium }) {
    switch (action) {
      case 'SELL_PUT':
        return strike - premium;
      case 'SELL_CALL':
        return strike + premium;
      case 'BUY_PUT':
        return strike - premium;
      case 'BUY_CALL':
        return strike + premium;
      default:
        return strike;
    }
  }

  // ---------------------------------------------------------------------
  // Single source of truth for expiration P&L. Returns the DOLLAR value of
  // the position (multiplier 100 * qty already baked in). Every scenario
  // table, risk simulator and payoff chart should call this.
  //
  // action: SELL_PUT | SELL_CALL | BUY_PUT | BUY_CALL (case insensitive).
  //   Additional aliases accepted: sell_put, buy_call, etc.
  // scenarioPrice: underlying price at expiry.
  // strike, premium: option strike and per-share premium.
  // qty: number of contracts (default 1).
  // ---------------------------------------------------------------------
  function calcPnLAtExpiry(action, scenarioPrice, strike, premium, qty = 1) {
    const mult = 100 * (qty || 1);
    const K = parseFloat(strike);
    const P = parseFloat(scenarioPrice);
    const prem = parseFloat(premium);
    if (!isFinite(K) || !isFinite(P) || !isFinite(prem)) return 0;
    const a = String(action || '').toLowerCase();
    switch (a) {
      case 'sell_put':  return (prem - Math.max(K - P, 0)) * mult;
      case 'sell_call': return (prem - Math.max(P - K, 0)) * mult;
      case 'buy_put':   return (Math.max(K - P, 0) - prem) * mult;
      case 'buy_call':  return (Math.max(P - K, 0) - prem) * mult;
      default:          return (prem - Math.max(K - P, 0)) * mult;
    }
  }

  // PnL at expiry given underlying price, per share (not multiplied by 100).
  function expiryPnl({ action, strike, premium, spotAtExpiry }) {
    const callPayoff = Math.max(spotAtExpiry - strike, 0);
    const putPayoff = Math.max(strike - spotAtExpiry, 0);
    switch (action) {
      case 'SELL_PUT':
        return premium - putPayoff;
      case 'SELL_CALL':
        return premium - callPayoff;
      case 'BUY_PUT':
        return putPayoff - premium;
      case 'BUY_CALL':
        return callPayoff - premium;
      default:
        return 0;
    }
  }

  // Option type + sign for action
  function actionMeta(action) {
    switch (action) {
      case 'SELL_PUT':
        return { type: 'put', sign: -1, side: 'short', label: 'Sell Put' };
      case 'SELL_CALL':
        return { type: 'call', sign: -1, side: 'short', label: 'Sell Call' };
      case 'BUY_PUT':
        return { type: 'put', sign: 1, side: 'long', label: 'Buy Put' };
      case 'BUY_CALL':
        return { type: 'call', sign: 1, side: 'long', label: 'Buy Call' };
      default:
        return { type: 'call', sign: 1, side: 'long', label: action };
    }
  }

  // Returns Prob. Lucro (profit) for single-leg at expiry using risk-neutral
  // lognormal distribution. For short put, profit iff S_T > BE.
  function probProfit({ action, S, K, T, r, sigma, q, premium }) {
    if (sigma <= 0 || T <= 0) {
      return expiryPnl({
        action,
        strike: K,
        premium,
        spotAtExpiry: S,
      }) > 0
        ? 1
        : 0;
    }
    const BE = breakeven({ action, strike: K, premium });
    const sqrtT = Math.sqrt(T);
    // P(S_T > x) = N(d) with d = [ln(S/x) + (r - q - 0.5σ²)T] / (σ√T)
    const d = (Math.log(S / BE) + (r - q - 0.5 * sigma * sigma) * T) /
      (sigma * sqrtT);
    switch (action) {
      case 'SELL_PUT':
      case 'BUY_CALL':
        return normCdf(d); // profit when S_T > BE
      case 'SELL_CALL':
      case 'BUY_PUT':
        return normCdf(-d); // profit when S_T < BE
      default:
        return 0.5;
    }
  }

  // Fractional Kelly with hard cap. Returns fraction of account to risk.
  // edge = p*b - q, where b = win/loss ratio, q = 1 - p
  function kellyFraction({ pWin, winAmount, lossAmount, fraction = 0.5, cap = 0.05 }) {
    if (winAmount <= 0 || lossAmount <= 0) return 0;
    const b = winAmount / lossAmount; // payoff ratio
    const q = 1 - pWin;
    const full = pWin - q / b;
    if (full <= 0) return 0;
    return Math.min(full * fraction, cap);
  }

  // Score 0-100 for single-leg option trade. Heuristic, combines:
  //  - Probability of profit
  //  - IV Rank (favors premium sellers when high, buyers when low)
  //  - Risk/Reward (credit-to-max-loss for short, reward/cost for long)
  //  - Theta per day vs margin (for short premium)
  //  - DTE sweet-spot (too close = gamma risk; too far = slow decay)
  function tradeScore(args) {
    return tradeScoreBreakdown(args).score;
  }

  // Same logic as tradeScore but returns each factor so the UI can render a
  // bar-chart breakdown. Contributions can be negative (penalties).
  function tradeScoreBreakdown({
    action,
    pProfit,
    ivRank,
    maxWin,
    maxLoss,
    dte,
    theta,
    vega,
    daysToEarnings,
    contractDte,
    vix,
    trend,
    rsi,
  }) {
    const meta = actionMeta(action);
    const factors = [];

    // ---- P(Lucro) — up to +40 ----
    const pLucroPts = Math.round(clamp(pProfit, 0, 1) * 40);
    factors.push({
      key: 'pLucro',
      label: 'P(Lucro)',
      contribution: pLucroPts,
      max: 40,
      weight: Math.abs(pLucroPts) / 40,
      detail: `${(pProfit * 100).toFixed(1)}%`,
    });

    // ---- IV Rank alignment — up to +20 / -10 ----
    const ivrClamped = clamp((ivRank ?? 50) / 100, 0, 1);
    let ivrPts;
    if (meta.side === 'short') {
      ivrPts = Math.round(ivrClamped * 20 - 5); // favors high IVR
    } else {
      ivrPts = Math.round((1 - ivrClamped) * 20 - 5); // favors low IVR
    }
    factors.push({
      key: 'ivr',
      label: 'IV Rank alinhado',
      contribution: ivrPts,
      max: 20,
      weight: Math.abs(ivrPts) / 20,
      detail: `IVR ${Math.round(ivRank ?? 0)} / ${
        meta.side === 'short' ? 'vendendo prêmio' : 'comprando prêmio'
      }`,
    });

    // ---- Risco/Retorno — up to +15 ----
    let rrPts = 0;
    let rrDetail = '—';
    if (isFinite(maxWin) && isFinite(maxLoss) && maxLoss > 0) {
      const rr = maxWin / maxLoss;
      const target = meta.side === 'short' ? 0.35 : 1.2;
      const ratio = Math.min(rr / target, 1.5);
      rrPts = Math.round((ratio / 1.5) * 15);
      rrDetail = `R/R ${rr.toFixed(2)} (alvo ${target})`;
    } else if (!isFinite(maxLoss)) {
      rrPts = -10;
      rrDetail = 'Perda ilimitada';
    }
    factors.push({
      key: 'rr',
      label: 'Risco/Retorno',
      contribution: rrPts,
      max: 15,
      weight: Math.abs(rrPts) / 15,
      detail: rrDetail,
    });

    // ---- DTE sweet-spot — up to +10 ----
    const dteScore = gaussian(dte, 35, 20);
    const dtePts = Math.round(dteScore * 10);
    factors.push({
      key: 'dte',
      label: 'DTE sweet-spot',
      contribution: dtePts,
      max: 10,
      weight: dtePts / 10,
      detail: `${dte}d (ideal ~35d)`,
    });

    // ---- Theta / Vega eficiência — up to +10 ----
    if (meta.side === 'short') {
      const thetaScore = clamp(Math.abs(theta) / 0.05, 0, 1);
      const thPts = Math.round(thetaScore * 10);
      factors.push({
        key: 'theta',
        label: 'Theta/dia eficiente',
        contribution: thPts,
        max: 10,
        weight: thPts / 10,
        detail: `${theta.toFixed(3)}/dia`,
      });
    } else {
      const vegaScore = clamp(Math.abs(vega) / 0.15, 0, 1);
      const vPts = Math.round(vegaScore * 10);
      factors.push({
        key: 'vega',
        label: 'Vega exposure',
        contribution: vPts,
        max: 10,
        weight: vPts / 10,
        detail: `${vega.toFixed(3)} / 1% IV`,
      });
    }

    // ---- Earnings risk — 0 or -20 ----
    if (daysToEarnings != null && daysToEarnings >= 0 && daysToEarnings <= (contractDte ?? dte)) {
      factors.push({
        key: 'earnings',
        label: 'Earnings dentro do período',
        contribution: -20,
        max: 20,
        weight: 1,
        detail: `em ${daysToEarnings}d`,
      });
    } else if (daysToEarnings != null) {
      factors.push({
        key: 'earnings',
        label: 'Earnings fora do período',
        contribution: 3,
        max: 5,
        weight: 0.6,
        detail: `em ${daysToEarnings}d`,
      });
    }

    // ---- VIX regime — +/- 5 ----
    if (typeof vix === 'number' && isFinite(vix)) {
      let vixPts = 0;
      let label = 'Regime VIX neutro';
      if (meta.side === 'short') {
        if (vix >= 22) { vixPts = 5; label = 'VIX alto favorece venda'; }
        else if (vix <= 13) { vixPts = -5; label = 'VIX baixo penaliza venda'; }
      } else {
        if (vix <= 13) { vixPts = 5; label = 'VIX baixo favorece compra'; }
        else if (vix >= 25) { vixPts = -5; label = 'VIX alto penaliza compra'; }
      }
      if (vixPts !== 0) {
        factors.push({
          key: 'vix',
          label,
          contribution: vixPts,
          max: 5,
          weight: Math.abs(vixPts) / 5,
          detail: `VIX ${vix.toFixed(2)}`,
        });
      }
    }

    // ---- Momentum fit — up to +7 ----
    if (trend) {
      const dirBullish =
        action === 'SELL_PUT' || action === 'BUY_CALL';
      let trPts = 0;
      if (trend === 'uptrend' && dirBullish) trPts = 7;
      else if (trend === 'downtrend' && !dirBullish) trPts = 7;
      else if (trend === 'uptrend' && !dirBullish) trPts = -7;
      else if (trend === 'downtrend' && dirBullish) trPts = -7;
      if (trPts !== 0) {
        factors.push({
          key: 'trend',
          label: 'Alinhamento com tendência',
          contribution: trPts,
          max: 7,
          weight: Math.abs(trPts) / 7,
          detail: `${trend} vs ${dirBullish ? 'bullish' : 'bearish'}`,
        });
      }
    }

    // ---- RSI caveat ----
    if (typeof rsi === 'number' && isFinite(rsi)) {
      const dirBullish =
        action === 'SELL_PUT' || action === 'BUY_CALL';
      if (rsi > 70 && dirBullish) {
        factors.push({
          key: 'rsi',
          label: 'Overbought vs operação bullish',
          contribution: -5,
          max: 5,
          weight: 1,
          detail: `RSI ${rsi.toFixed(1)}`,
        });
      } else if (rsi < 30 && !dirBullish) {
        factors.push({
          key: 'rsi',
          label: 'Oversold vs operação bearish',
          contribution: -5,
          max: 5,
          weight: 1,
          detail: `RSI ${rsi.toFixed(1)}`,
        });
      }
    }

    const total = factors.reduce((a, f) => a + f.contribution, 0);
    return {
      score: Math.round(clamp(total, 0, 100)),
      factors,
    };
  }

  function verdictFromScore(score) {
    if (score >= 75) return { label: 'GO', color: 'green' };
    if (score >= 55) return { label: 'OK', color: 'green' };
    if (score >= 40) return { label: 'WATCH', color: 'yellow' };
    return { label: 'PASS', color: 'red' };
  }

  function clamp(x, lo, hi) {
    return Math.min(Math.max(x, lo), hi);
  }

  function gaussian(x, mu, sigma) {
    const z = (x - mu) / sigma;
    return Math.exp(-0.5 * z * z);
  }

  // -----------------------------------------------------------------------
  // European number formatting: "1.234,56" (dot = thousands, comma = decimal)
  // -----------------------------------------------------------------------
  function fmtEu(x, digits = 2) {
    if (x == null || !isFinite(x)) return '—';
    return Number(x).toLocaleString('de-DE', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }
  function fmtCur(x, digits = 2, currency = '$') {
    if (x == null || !isFinite(x)) return '—';
    const sign = x < 0 ? '-' : '';
    return `${sign}${currency}${fmtEu(Math.abs(x), digits)}`;
  }
  function fmtEur(x, digits = 2) {
    if (x == null || !isFinite(x)) return '—';
    const sign = x < 0 ? '-' : '';
    return `${sign}€${fmtEu(Math.abs(x), digits)}`;
  }
  function fmtPct(x, digits = 2) {
    if (x == null || !isFinite(x)) return '—';
    return `${fmtEu(x * 100, digits)}%`;
  }
  function fmtPctRaw(x, digits = 2) {
    if (x == null || !isFinite(x)) return '—';
    return `${fmtEu(x, digits)}%`;
  }
  function fmtNum(x, digits = 4) {
    if (x == null || !isFinite(x)) return '—';
    return fmtEu(x, digits);
  }
  function fmtSignedPct(x, digits = 2) {
    if (x == null || !isFinite(x)) return '—';
    const s = x >= 0 ? '+' : '';
    return `${s}${fmtEu(x, digits)}%`;
  }
  function fmtBigCur(x, currency = '€') {
    if (x == null || !isFinite(x)) return '—';
    const sign = x < 0 ? '-' : '';
    const a = Math.abs(x);
    if (a >= 1e12) return `${sign}${currency}${fmtEu(a / 1e12, 2)}T`;
    if (a >= 1e9) return `${sign}${currency}${fmtEu(a / 1e9, 2)}B`;
    if (a >= 1e6) return `${sign}${currency}${fmtEu(a / 1e6, 2)}M`;
    if (a >= 1e3) return `${sign}${currency}${fmtEu(a / 1e3, 2)}K`;
    return `${sign}${currency}${fmtEu(a, 2)}`;
  }

  window.OT_MATH = {
    normCdf,
    normPdf,
    bsPrice,
    bsGreeks,
    probItm,
    probProfit,
    breakeven,
    expiryPnl,
    calcPnLAtExpiry,
    actionMeta,
    kellyFraction,
    tradeScore,
    tradeScoreBreakdown,
    verdictFromScore,
    clamp,
    fmtEu,
    fmtCur,
    fmtEur,
    fmtPct,
    fmtPctRaw,
    fmtSignedPct,
    fmtNum,
    fmtBigCur,
  };
})();
