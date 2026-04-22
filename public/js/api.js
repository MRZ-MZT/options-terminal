// ============================================================================
// api.js — Thin fetch wrappers + prompt builder.
// Exposed on window.OT_API.
// ============================================================================
(function () {
  'use strict';

  async function jsonFetch(url, options = {}) {
    const res = await fetch(url, options);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      /* non-json body */
    }
    if (!res.ok) {
      const err = new Error(
        (data && data.error) || text || `HTTP ${res.status}`
      );
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const getQuote = (symbol) =>
    jsonFetch(`/api/quote?symbol=${encodeURIComponent(symbol)}`);
  const getMarket = () => jsonFetch('/api/market');
  const getNews = (symbol) =>
    jsonFetch(`/api/news?symbol=${encodeURIComponent(symbol)}`);
  const getTechnicals = (symbol) =>
    jsonFetch(`/api/technicals?symbol=${encodeURIComponent(symbol)}`);
  const getMacro = () => jsonFetch('/api/macro');
  const getChart = (symbol, range = '3mo') =>
    jsonFetch(
      `/api/chart?symbol=${encodeURIComponent(symbol)}&range=${encodeURIComponent(range)}`
    );

  // Orchestrator — single round-trip that returns quote + technicals + macro
  // + news in parallel. DTE is optional; when provided, the server returns a
  // macro calendar and earnings radar annotated with `withinDTE` flags.
  const getBundle = (symbol, dte) => {
    const q = new URLSearchParams({ symbol });
    if (dte != null && Number.isFinite(+dte) && +dte > 0) q.set('dte', +dte);
    return jsonFetch(`/api/bundle?${q.toString()}`);
  };

  // -------------------------------------------------------------------------
  // Streams the /api/ai SSE response and calls onDelta(text) for each chunk.
  // -------------------------------------------------------------------------
  function streamAi({ system, messages, onDelta, onDone, onError, signal }) {
    const controller = new AbortController();
    if (signal) signal.addEventListener('abort', () => controller.abort());

    const promise = (async () => {
      try {
        const res = await fetch('/api/ai', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ system, messages }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text();
          throw new Error(text || `HTTP ${res.status}`);
        }
        if (!res.body) throw new Error('No response body');

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = null;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let idx;
          while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            if (line === '') {
              currentEvent = null;
              continue;
            }
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
              continue;
            }
            if (line.startsWith('data:')) {
              const data = line.slice(5).trim();
              if (!data) continue;
              try {
                const evt = JSON.parse(data);
                if (
                  evt.type === 'content_block_delta' &&
                  evt.delta &&
                  evt.delta.type === 'text_delta'
                ) {
                  onDelta && onDelta(evt.delta.text);
                } else if (evt.type === 'message_stop') {
                  onDone && onDone();
                } else if (evt.type === 'error') {
                  throw new Error(evt.error?.message || 'Anthropic error');
                }
              } catch (err) {
                if (currentEvent === 'error') throw err;
              }
            }
          }
        }
        onDone && onDone();
      } catch (err) {
        if (err.name === 'AbortError') return;
        onError && onError(err);
      }
    })();

    return { promise, abort: () => controller.abort() };
  }

  // -------------------------------------------------------------------------
  // Super-prompt builder — all available context goes in every time.
  // contract = { action, ticker, spot, strike, premium, dte, qty, iv, ivr }
  // quant    = { breakeven, distBE, maxProfit, maxLoss, premAnn, delta,
  //              gamma, thetaDay, vega, impliedMove, kellyEur, contracts,
  //              ev, score }
  // liveData = { price, changePct, low52, high52, beta, pe, marketCap,
  //              realizedVol, nextEarnings, daysToEarnings }
  // technicals = { trend, rsi, mom5d, mom20d, vsS20, vsS50, atr, support,
  //                resistance, volRatio, bbPosition }
  // macro = { vix, vixChange5d, us10y, dxy, nextFOMC{date,daysUntil},
  //           nextECB{date,daysUntil} }
  // news  = [{ title, publisher, sentiment }]
  // -------------------------------------------------------------------------
  function buildPrompt(contract, quant, liveData, technicals, macro, news) {
    const fmt = (v, suffix = '') =>
      v == null || !isFinite(v) ? '—' : `${v}${suffix}`;

    const earningsWarning =
      liveData.nextEarnings && liveData.daysToEarnings != null
        ? liveData.daysToEarnings <= contract.dte
          ? `[!] EARNINGS em ${liveData.nextEarnings} (${liveData.daysToEarnings} dias) — DENTRO DO PERÍODO DA OPÇÃO`
          : `Earnings em ${liveData.nextEarnings} (${liveData.daysToEarnings} dias — FORA do período)`
        : 'Data de earnings desconhecida';

    const fomcWarning =
      macro.nextFOMC && macro.nextFOMC.daysUntil != null
        ? macro.nextFOMC.daysUntil <= contract.dte
          ? `[!] FOMC em ${macro.nextFOMC.date} (${macro.nextFOMC.daysUntil}d) — DENTRO DO PERÍODO`
          : `FOMC em ${macro.nextFOMC.date} (${macro.nextFOMC.daysUntil}d — fora do período)`
        : 'FOMC indisponível';

    const ecbLine = macro.nextECB
      ? `ECB: ${macro.nextECB.date} (${macro.nextECB.daysUntil}d)`
      : 'ECB: indisponível';

    const trendTxt = technicals.trend
      ? technicals.trend.toUpperCase()
      : 'INDISPONÍVEL';

    const rsiTag =
      technicals.rsi == null
        ? ''
        : technicals.rsi < 30
          ? '— OVERSOLD'
          : technicals.rsi > 70
            ? '— OVERBOUGHT'
            : '— neutro';

    const volTag =
      technicals.volRatio == null
        ? '—'
        : technicals.volRatio > 1.2
          ? 'ACIMA da média'
          : technicals.volRatio < 0.8
            ? 'ABAIXO da média'
            : 'normal';

    const newsLines = (news || [])
      .slice(0, 3)
      .map(
        (n, i) =>
          `${i + 1}. [${(n.sentiment || 'neutral').toUpperCase()}] ${n.title} — ${n.publisher || ''}`
      )
      .join('\n') || '(sem notícias)';

    return `Você é o co-gestor de portfólio de um hedge fund europeu com €45.000 sob gestão. Benchmark: 15% ao ano. Analise esta operação com máximo rigor.

═══ OPERAÇÃO ═══
Estrutura: ${contract.action} | Ticker: ${contract.ticker}
Spot: ${fmt(contract.spot)} | Strike: ${fmt(contract.strike)} | Prêmio: ${fmt(contract.premium)}
DTE: ${contract.dte} dias | Contratos: ${contract.qty}
Breakeven: ${fmt(quant.breakeven)} (${fmt(quant.distBE, '%')} do spot)
Max Lucro: ${fmt(quant.maxProfit)} | Max Perda: ${fmt(quant.maxLoss)}
Prêmio anualizado: ${fmt(quant.premAnn, '%')}

═══ DADOS AO VIVO ═══
Preço: ${fmt(liveData.price)} (${fmt(liveData.changePct, '%')} hoje)
52w: ${fmt(liveData.low52)} — ${fmt(liveData.high52)}
Beta: ${fmt(liveData.beta)} | P/E: ${fmt(liveData.pe)} | Market Cap: ${fmt(liveData.marketCap)}
IV implícita: ${fmt(contract.iv, '%')} | IV Rank: ${fmt(contract.ivr)}/100
Volatilidade realizada 52s: ${fmt(liveData.realizedVol, '%')}

═══ MOMENTUM TÉCNICO ═══
Tendência: ${trendTxt}
RSI(14): ${fmt(technicals.rsi)} ${rsiTag}
Momentum 5d: ${fmt(technicals.mom5d, '%')} | Momentum 20d: ${fmt(technicals.mom20d, '%')}
Preço vs SMA20: ${fmt(technicals.vsS20, '%')} | vs SMA50: ${fmt(technicals.vsS50, '%')}
ATR(14): ${fmt(technicals.atr, '%')} do preço
Suporte: ${fmt(technicals.support)} | Resistência: ${fmt(technicals.resistance)}
Volume: ${volTag} (${fmt(technicals.volRatio, 'x')} média 20d)
Posição nas Bollinger Bands: ${fmt(technicals.bbPosition, '%')}

═══ EVENTOS CRÍTICOS ═══
${earningsWarning}
${fomcWarning}
${ecbLine}
VIX atual: ${fmt(macro.vix)} (${macro.vixChange5d > 0 ? '+' : ''}${fmt(macro.vixChange5d, '%')} em 5d)
US10Y: ${fmt(macro.us10y, '%')} | DXY: ${fmt(macro.dxy)}

═══ GREGAS ═══
Delta: ${fmt(quant.delta)} | Gamma: ${fmt(quant.gamma)} | Theta/dia: ${fmt(quant.thetaDay)}
Vega: ${fmt(quant.vega)} | Movimento implícito (${contract.dte}d): ±${fmt(quant.impliedMove, '%')}

═══ SIZING (KELLY) ═══
Kelly fracionário: €${fmt(quant.kellyEur)} → ${quant.contracts} contrato(s)
EV estimado: ${fmt(quant.ev)} | Score quant: ${quant.score}/100

═══ NOTÍCIAS RECENTES (${contract.ticker}) ═══
${newsLines}

Responda em português. Estrutura OBRIGATÓRIA:

**VEREDICTO:** [EXECUTAR / AGUARDAR / EVITAR] — motivo em 1 linha

**EDGE REAL:** O que justifica esta operação? Theta decay, IV premium, posicionamento técnico? É um edge real ou ilusório dado o contexto atual?

**RISCOS CRÍTICOS:** Os 3 riscos mais concretos desta operação específica hoje. Não genéricos.

**CONTEXTO MACRO:** FOMC/ECB/earnings afetam esta operação? Como o VIX de ${fmt(macro.vix)} muda o sizing?

**TÉCNICO:** O momentum de ${trendTxt.toLowerCase()} e RSI ${fmt(technicals.rsi)} suportam ou contradizem a direção da estrutura?

**GESTÃO ATIVA:** Stop exato no ativo ($X) e na opção ($X). Qual evento cancela a tese imediatamente? Quando reduzir parcialmente?

**SIZING FINAL:** Dado o contexto completo, ${quant.contracts} contrato(s) é adequado? Ajuste se necessário com justificativa.

Seja brutalmente honesto. Se a operação for ruim dadas as condições atuais, diga claramente. Zero disclaimers. Você tem o dinheiro em risco.`;
  }

  window.OT_API = {
    getQuote,
    getMarket,
    getNews,
    getTechnicals,
    getMacro,
    getBundle,
    getChart,
    streamAi,
    buildPrompt,
  };
})();
