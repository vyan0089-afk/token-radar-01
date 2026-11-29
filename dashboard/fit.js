// fit.js — THE shared fit: one implementation used by Node (main.ts /
// lib/model.ts) and by this dashboard in the browser. Plain JS, no imports,
// no network, no Date/random in the fit path: the same bytes fit the curve
// and the odds in both places, so the page refits the board from the shipped
// protocols and checks it against the rows the program wrote. Radar-11.
// Curve: log10(mcap) = a + b x log10(TVL) + bridge shift, MAD-trimmed
// (leave-one-out winner, x2.71). Odds (O6a): age-band rate + ridge logit +
// family rate (first word of the name, shrunk k=5), averaged in logit space.
// Implied value = curve value x launch odds. No hand multiplier anywhere.
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FIT = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';
  var DAY_MS = 86400000;
  var LOGIT_MIN_CATEGORY = 25;
  var LOGIT_LAMBDA = 10;
  var FAMILY_SHRINK_K = 5;

  function finite(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }
  function ageDays(asOf, listedAt) {
    if (listedAt === null || listedAt === undefined) return null;
    var a = Date.parse(asOf + 'T00:00:00Z');
    var b = Date.parse(listedAt + 'T00:00:00Z');
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return Math.max(0, Math.floor((a - b) / DAY_MS));
  }
  function ageBand(age) {
    if (age === null || age === undefined) return 4;
    if (age < 365) return 0;
    if (age < 730) return 1;
    if (age < 1095) return 2;
    return 3;
  }
  function hasToken(p) { return p.symbol !== null && p.symbol !== undefined; }
  function isBridge(p) { return (p.category || '').toLowerCase().indexOf('bridge') !== -1; }
  function growthFraction(p, model) {
    return Math.min(model.growth_cap, Math.max(model.growth_floor, finite(p.change_7d, 0))) / 100;
  }
  function logAge(p, asOf, model) {
    var age = ageDays(asOf, p.listed_at);
    return Math.log10(Math.max(30, age === null ? model.unknown_age_days : age));
  }
  function median(values) {
    if (values.length === 0) return null;
    var s = values.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }
  function quantile(sorted, q) {
    if (sorted.length === 0) return 0;
    var pos = (sorted.length - 1) * q;
    var lo = Math.floor(pos);
    var hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }
  function rSquared(actual, predicted) {
    if (actual.length === 0) return 0;
    var mean = actual.reduce(function (s, v) { return s + v; }, 0) / actual.length;
    var ssRes = 0, ssTot = 0;
    for (var i = 0; i < actual.length; i++) {
      ssRes += (actual[i] - predicted[i]) * (actual[i] - predicted[i]);
      ssTot += (actual[i] - mean) * (actual[i] - mean);
    }
    return ssTot > 0 ? 1 - ssRes / ssTot : 0;
  }
  function solveLinear(A, b) {
    var n = b.length;
    var M = A.map(function (row, i) { return row.concat([b[i]]); });
    for (var c = 0; c < n; c++) {
      var piv = c;
      for (var r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      var tmp = M[c]; M[c] = M[piv]; M[piv] = tmp;
      var d = M[c][c];
      if (Math.abs(d) < 1e-12) return null;
      for (var rr = 0; rr < n; rr++) {
        if (rr === c) continue;
        var f = M[rr][c] / d;
        for (var k = c; k <= n; k++) M[rr][k] -= f * M[c][k];
      }
    }
    return M.map(function (row, i) { return row[n] / M[i][i]; });
  }
  function solveLeastSquares(rows, ys) {
    var k = rows[0].length;
    var A = [], b = [];
    for (var i = 0; i < k; i++) { A.push(new Array(k).fill(0)); b.push(0); }
    for (var r = 0; r < rows.length; r++) {
      for (var a = 0; a < k; a++) {
        b[a] += rows[r][a] * ys[r];
        for (var c = 0; c < k; c++) A[a][c] += rows[r][a] * rows[r][c];
      }
    }
    return solveLinear(A, b);
  }
  function fittable(protocols) {
    return protocols.filter(function (p) { return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0; });
  }
  // Trimmed fit pool: OLS on log10(TVL) alone, then drop protocols whose
  // market cap sits over 2.5 MAD deviations from it — one pass.
  function trimmedPool(listed) {
    var poolN = listed.length;
    if (poolN < 20) return { kept: listed, trimmed_n: 0 };
    var xs = listed.map(function (p) { return Math.log10(p.tvl_usd); });
    var ys = listed.map(function (p) { return Math.log10(p.mcap_usd); });
    var n = listed.length;
    var mx = xs.reduce(function (s, v) { return s + v; }, 0) / n;
    var my = ys.reduce(function (s, v) { return s + v; }, 0) / n;
    var sxx = 0, sxy = 0;
    for (var i = 0; i < n; i++) { sxx += (xs[i] - mx) * (xs[i] - mx); sxy += (xs[i] - mx) * (ys[i] - my); }
    var b = sxx > 0 ? sxy / sxx : 0;
    var a = my - b * mx;
    var residuals = listed.map(function (p) { return Math.log10(p.mcap_usd) - (a + b * Math.log10(p.tvl_usd)); });
    var med = median(residuals) === null ? 0 : median(residuals);
    var mad = (median(residuals.map(function (r) { return Math.abs(r - med); })) || 0) * 1.4826;
    if (mad <= 0) return { kept: listed, trimmed_n: 0 };
    var kept = listed.filter(function (_, i) { return Math.abs(residuals[i] - med) <= 2.5 * mad; });
    if (kept.length < 20) return { kept: listed, trimmed_n: 0 };
    return { kept: kept, trimmed_n: poolN - kept.length };
  }
  // Two-term size curve on `listed`: trimmed pool, least squares on
  // [1, log10(TVL), bridge]. Falls back to the plain curve if singular.
  function fitCurve(listed) {
    var poolN = listed.length;
    if (poolN === 0) return { a: 0, b: 0, bridge_shift: 0, n: 0, pool_n: 0, trimmed_n: 0, r2: 0 };
    var tp = trimmedPool(listed);
    var kept = tp.kept, trimmed_n = tp.trimmed_n;
    var coef = solveLeastSquares(
      kept.map(function (p) { return [1, Math.log10(p.tvl_usd), isBridge(p) ? 1 : 0]; }),
      kept.map(function (p) { return Math.log10(p.mcap_usd); })
    );
    if (coef === null) {
      var ys = kept.map(function (p) { return Math.log10(p.mcap_usd); });
      return { a: median(ys) || 0, b: 0, bridge_shift: 0, n: kept.length, pool_n: poolN, trimmed_n: trimmed_n, r2: 0 };
    }
    var predicted = kept.map(function (p) { return coef[0] + coef[1] * Math.log10(p.tvl_usd) + coef[2] * (isBridge(p) ? 1 : 0); });
    return {
      a: coef[0], b: coef[1], bridge_shift: coef[2], n: kept.length,
      pool_n: poolN, trimmed_n: trimmed_n,
      r2: rSquared(kept.map(function (p) { return Math.log10(p.mcap_usd); }), predicted),
    };
  }
  function curveValue(curve, tvl, bridge) {
    return Math.pow(10, curve.a + curve.b * Math.log10(Math.max(1, tvl)) + (bridge ? curve.bridge_shift : 0));
  }
  function sigmoid(x) { return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x)))); }
  function logitOf(o) {
    var c = Math.min(0.99, Math.max(0.01, o));
    return Math.log(c / (1 - c));
  }
  // Age-band x category rate: the share with a token in the same age band;
  // a category's rate inside the band is shrunk toward the band rate.
  function launchOdds(protocols, asOf, protocol, model) {
    var band = ageBand(ageDays(asOf, protocol.listed_at));
    var inBand = protocols.filter(function (p) { return ageBand(ageDays(asOf, p.listed_at)) === band; });
    function share(list) { return list.length === 0 ? 0.55 : list.filter(hasToken).length / list.length; }
    var bandRate = share(inBand);
    function clamp(v) { return Math.min(model.odds_cap, Math.max(model.odds_floor, v)); }
    if (protocol.category !== null && protocol.category !== undefined) {
      var catInBand = inBand.filter(function (p) { return p.category === protocol.category; });
      if (catInBand.length > 0) {
        var w = catInBand.length / (catInBand.length + model.odds_shrink_k);
        return { odds: clamp(w * share(catInBand) + (1 - w) * bandRate), n: catInBand.length, band: band, band_n: inBand.length, band_rate: bandRate, perCategory: true };
      }
    }
    return { odds: clamp(bandRate), n: inBand.length, band: band, band_n: inBand.length, band_rate: bandRate, perCategory: false };
  }
  function familyFirstWord(name) {
    var parts = name.split(/\s+/).filter(function (s) { return s.length > 0; });
    return parts.length > 0 ? parts[0] : name;
  }
  // Family rate (O6a): protocols sharing the first word of the name, minus
  // itself; their token share, shrunk toward the band odds (k=5). Null
  // when there is no family — the ensemble falls back to band + logit.
  function familyRate(protocols, protocol, bandOdds) {
    var first = familyFirstWord(protocol.name);
    var fam = protocols.filter(function (q) { return q.slug !== protocol.slug && familyFirstWord(q.name) === first; });
    if (fam.length === 0) return null;
    var share = fam.filter(hasToken).length / fam.length;
    var w = fam.length / (fam.length + FAMILY_SHRINK_K);
    var rate = Math.min(0.95, Math.max(0.05, w * share + (1 - w) * bandOdds));
    return { rate: rate, n: fam.length };
  }
  // Logit features: one dummy per age band, one per frequent category, plus
  // the selected continuous terms in order: log10 TVL, growth, chains, log age.
  var CONTINUOUS = ['logTVL', 'growth', 'chains', 'logAge'];
  function logitFeatures(asOf, topCats, p, model, continuous) {
    var band = ageBand(ageDays(asOf, p.listed_at));
    var feats = [0, 0, 0, 0, 0];
    feats[band] = 1;
    for (var i = 0; i < topCats.length; i++) feats.push(p.category === topCats[i] ? 1 : 0);
    var age = ageDays(asOf, p.listed_at);
    var vals = {
      logTVL: Math.log10(Math.max(1, p.tvl_usd)),
      growth: growthFraction(p, model),
      chains: Math.min(p.chains.length, 5),
      logAge: Math.log10(Math.max(30, age === null ? model.unknown_age_days : age)),
    };
    for (var j = 0; j < continuous.length; j++) feats.push(vals[continuous[j]]);
    return feats;
  }
  // Ridge logit for "has a token", by IRLS on `train`. Deterministic: fixed
  // iteration cap, fixed ridge, no random start. `continuous` selects the
  // continuous terms (default: all four, the O6a logit).
  function fitLogitModel(train, asOf, model, continuous) {
    continuous = continuous || CONTINUOUS.slice();
    var counts = {};
    for (var i = 0; i < train.length; i++) {
      var c = train[i].category;
      if (c !== null && c !== undefined) counts[c] = (counts[c] || 0) + 1;
    }
    var topCats = Object.keys(counts).filter(function (c) { return counts[c] >= LOGIT_MIN_CATEGORY; }).sort();
    var rows = train.map(function (p) { return { x: [1].concat(logitFeatures(asOf, topCats, p, model, continuous)), y: hasToken(p) ? 1 : 0 }; });
    var k = rows[0].x.length;
    var means = new Array(k).fill(0);
    var sds = new Array(k).fill(1);
    for (var j = 1; j < k; j++) {
      var vals = rows.map(function (r) { return r.x[j]; });
      var m = vals.reduce(function (s, v) { return s + v; }, 0) / vals.length;
      var sd = Math.sqrt(vals.reduce(function (s, v) { return s + (v - m) * (v - m); }, 0) / vals.length);
      var isDummy = vals.every(function (v) { return v === 0 || v === 1; });
      means[j] = m;
      sds[j] = isDummy ? 1 : (sd > 0 ? sd : 1);
    }
    function zOf(x) { return x.map(function (v, jj) { return (v - means[jj]) / sds[jj]; }); }
    var beta = new Array(k).fill(0);
    for (var it = 0; it < 60; it++) {
      var A = [], g = [];
      for (var a = 0; a < k; a++) { A.push(new Array(k).fill(0)); g.push(0); }
      for (var r = 0; r < rows.length; r++) {
        var z = zOf(rows[r].x);
        var eta = z.reduce(function (s, v, jj) { return s + beta[jj] * v; }, 0);
        var pr = sigmoid(eta);
        var w = Math.max(pr * (1 - pr), 1e-6);
        for (var ii = 0; ii < k; ii++) {
          g[ii] += (rows[r].y - pr) * z[ii];
          for (var jj = 0; jj < k; jj++) A[ii][jj] += w * z[ii] * z[jj];
        }
      }
      for (var d = 1; d < k; d++) A[d][d] += LOGIT_LAMBDA;
      var step = solveLinear(A, g);
      if (step === null) break;
      beta = beta.map(function (b, idx) { return b + step[idx]; });
      if (Math.max.apply(null, step.map(Math.abs)) < 1e-6) break;
    }
    return function (p) {
      var z = zOf([1].concat(logitFeatures(asOf, topCats, p, model, continuous)));
      return sigmoid(z.reduce(function (s, v, jj) { return s + beta[jj] * v; }, 0));
    };
  }
  // Launch-odds model on `protocols`: the mean, in logit space, of the parts
  // `options` asks for (band rate, ridge logit, family rate). Default is the
  // full O6a ensemble. No family: average the parts present, as Radar-9 did.
  function fitOddsModel(protocols, asOf, model, options) {
    options = options || {};
    var useBand = options.band !== false;
    var useFamily = options.family !== false;
    var logitCont = options.logit === undefined ? CONTINUOUS.slice() : options.logit;
    var logitPredict = logitCont === null ? null : fitLogitModel(protocols, asOf, model, logitCont);
    return {
      predict: function (p) {
        var band = useBand ? launchOdds(protocols, asOf, p, model) : null;
        var lo = logitPredict === null ? null : logitPredict(p);
        var fam = null;
        if (useFamily && band !== null) fam = familyRate(protocols, p, band.odds);
        else if (useFamily && !useBand) fam = familyRate(protocols, p, 0.55);
        var parts = [];
        if (band !== null) parts.push(logitOf(band.odds));
        if (lo !== null) parts.push(logitOf(lo));
        if (fam !== null) parts.push(logitOf(fam.rate));
        var odds = parts.length === 0 ? 0.55 : sigmoid(parts.reduce(function (s, v) { return s + v; }, 0) / parts.length);
        return {
          odds: odds,
          bandOdds: band === null ? 0.55 : band.odds,
          logitOdds: lo === null ? 0.55 : lo,
          familyOdds: fam === null ? null : fam.rate,
          familyN: fam === null ? 0 : fam.n,
          familyRate: fam === null ? null : fam.rate,
          band: band === null ? 4 : band.band,
          band_n: band === null ? 0 : band.band_n,
          band_rate: band === null ? 0.55 : band.band_rate,
          perCategory: band === null ? false : band.perCategory,
          n: band === null ? 0 : band.n,
        };
      },
    };
  }
  // Refit curve + odds from the shipped protocols, recompute every shipped
  // row (curve value, odds, implied value, rank) and compare. `opts` carries
  // asOf, the model constants and the curve kind the program chose
  // ('logtvl-bridge', the leave-one-out winner; any other kind is reported,
  // not refitted here). Deterministic. Returns the live curve, the match
  // count and any rows that differ — so the caller only claims a recompute
  // that really passed.
  function recomputeBoard(protocols, rows, opts) {
    var asOf = opts.asOf, model = opts.model;
    if (opts.curveKind !== 'logtvl-bridge') {
      return { curve: null, matched: 0, total: rows.length, mismatches: [], error: 'curve kind ' + opts.curveKind + ' is not refitted here' };
    }
    var pool = fittable(protocols).filter(function (p) { return p.category !== 'CEX'; });
    var curve = fitCurve(pool);
    var oddsModel = fitOddsModel(protocols, asOf, model);
    var bySlug = {};
    for (var i = 0; i < protocols.length; i++) bySlug[protocols[i].slug] = protocols[i];
    var scored = rows.map(function (r) {
      var p = bySlug[r.slug];
      var curveVal = curveValue(curve, p.tvl_usd, isBridge(p));
      var odds = oddsModel.predict(p).odds;
      var implied = Math.max(1, Math.round(curveVal * odds));
      return { slug: r.slug, implied: implied };
    });
    scored.sort(function (a, b) { return b.implied - a.implied || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0); });
    var shipped = {};
    for (var j = 0; j < rows.length; j++) shipped[rows[j].slug] = rows[j];
    var mismatches = [];
    scored.forEach(function (s, idx) {
      var sh = shipped[s.slug];
      if (sh.implied_value_usd !== s.implied || sh.rank !== idx + 1) {
        mismatches.push({ slug: s.slug, shipped_implied: sh.implied_value_usd, recomputed_implied: s.implied, shipped_rank: sh.rank, recomputed_rank: idx + 1 });
      }
    });
    return { curve: curve, matched: rows.length - mismatches.length, total: rows.length, mismatches: mismatches, recomputed: scored };
  }
  return {
    ageDays: ageDays, ageBand: ageBand, hasToken: hasToken, isBridge: isBridge,
    growthFraction: growthFraction, logAge: logAge, median: median, quantile: quantile,
    rSquared: rSquared, solveLinear: solveLinear, solveLeastSquares: solveLeastSquares,
    trimmedPool: trimmedPool, fitCurve: fitCurve, curveValue: curveValue,
    sigmoid: sigmoid, logitOf: logitOf, launchOdds: launchOdds, familyRate: familyRate,
    fitLogitModel: fitLogitModel, fitOddsModel: fitOddsModel,
    recomputeBoard: recomputeBoard, CONTINUOUS: CONTINUOUS,
  };
});
