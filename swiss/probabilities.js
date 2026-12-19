const swissModel = (() => {
  const { cutBands, upperCut, resistanceData, countDistributions } = curveData;

  function score(terms, beta) {
    let z = 0;
    for (let i = 0; i < beta.length; ++i) z += terms[i] * beta[i];
    return z;
  }

  function probit(terms, beta) {
    return cdf(score(terms, beta));
  }

  function cdf(z) {
    // Normal CDF approximation
    if (z === 0) return .5;
    const u = 1 / (1 + .2316419 * Math.abs(z));
    const tail = .3989422804014327 * Math.exp(-.5 * z * z) * u *
      (.31938153 + u * (-.356563782 + u * (1.781477937 + u * (-1.821255978 + u * 1.330274429))));
    return z < 0 ? tail : 1 - tail;
  }

  function features(n, tie, day1) {
    const rounds = Math.ceil(Math.log2(n)) + 2;
    const x = 2 * (Math.log2(n) - rounds + 3) - 1;
    const t = (tie - 15) / 5, d = (day1 - 60) / 30;
    const terms = [1, x, t, d, t * t, t * d, t * t * d, x * x, x * t, x * d, d * d];
    return { rounds, terms };
  }

  function highCut(n, event, tie, day1, mode = curveData.defaultMode) {
    const { rounds, terms } = features(n, tie, day1);
    const { human, machine } = curveData.modes;
    const a = human.coefficients[event][rounds], b = machine.coefficients[event][rounds];
    const p = (probit(terms, a) + probit(terms, b)) / 2, q = 1 - p;

    // Human vs. Machine adjustment
    const t = terms[2], d = (1 + terms[3]) / 2;
    const g = curveData.halfGap[event][rounds];
    const j = t < 0 ? 0 : 1;
    const u = t < 0 ? 1 + t : t;
    const c = i =>
      (1 - d) * ((1 - u) * g[j][i] + u * g[j + 1][i]) +
      d * ((1 - u) * g[j + 3][i] + u * g[j + 4][i]);
    const p2 = p * p, q2 = q * q, p4 = p2 * p2, q4 = q2 * q2;
    const gap = p * q * (
      8 * q4 * q2 * c(0) +
      28 * p * q4 * q * c(1) +
      56 * p2 * q4 * c(2) +
      70 * p2 * p * q2 * q * c(3) +
      56 * p4 * q2 * c(4) +
      28 * p4 * p * q * c(5) +
      8 * p4 * p2 * c(6)
    );

    const h = mode === "human";
    return Math.max(0, Math.min(1, h ? p - gap : p + gap));
  }

  // For each count at X-1-2 or better, estimate the chance of 17+ at X-2-1 or better.
  function overflow(n, event, tie, day1, mode = curveData.defaultMode) {
    const { rounds, terms } = features(n, tie, day1);
    const group = event === "worlds" ? "worlds" : "standard";
    const { common, offsets } = resistanceData[group][rounds];
    const z = score(terms, common);
    return offsets[mode + "-" + event].map(beta => cdf(z + score(terms, beta)));
  }

  function pooledOverflow(counts, conditional, start, end) {
    // Weighted average for grouped bars
    let joint = 0, total = 0;
    for (let k = start; k <= end; ++k) {
      joint += counts[k] * conditional[k];
      total += counts[k];
    }
    return total ? joint / total : null;
  }

  // Calculate individual cut probabilities
  function cutLines(n, event, tie, day1, mode = curveData.defaultMode) {
    const combined = highCut(n, event, tie, day1, mode);
    const { rounds, terms } = features(n, tie, day1);
    const group = event === "worlds" ? "worlds" : "standard";
    const key = mode + "-" + event;
    const upper = Math.min(combined, probit(terms, upperCut[group][rounds][key]));
    const [lowFit, belowFit] = cutBands[group][rounds][key];
    const low = Math.min(1 - combined, probit(terms, lowFit));
    const below = Math.min(low, probit(terms, belowFit));

    return {
      combined,
      upper,
      exact: combined - upper,
      twoLossOneTie: 1 - combined - low,
      threeLoss: low - below,
      below
    };
  }

  function countFeatures(n, event, tie, day1, mode) {
    const rounds = Math.ceil(Math.log2(n)) + 2;
    const x = 2 * (Math.log2(n) - rounds + 3) - 1, t = (tie - 15) / 5, d = (day1 - 60) / 30;
    const z = (rounds - 12) / 3, w = +(event === "worlds"), m = +(mode === "machine") - .5;
    const e = event === "regional" ? -1 : 0;

    return [
      1, x, t, d, z, w, x * x, t * t, d * d, z * z,
      x * t, x * d, x * z, t * d, t * z, d * z, w * x, w * t, w * z, w * d,
      x * x * t, x * t * t, t * t * z, z * z * t, w * z * t, t * t * d,
      +(rounds === 15), m, m * x, m * t, e, e * e
    ];
  }

  // Split distribution at 8 players
  function countTails(fit, f, mass) {
    const offset = fit.local[Math.round(3 * f[4] + 3 + 7 * f[5])];
    const p = Array(18).fill(0);
    p[0] = 1;
    p[8] = mass;
    for (let k = 1; k < 8; ++k) {
      const z = score(f, fit.low[k - 1]) + score(f, offset[k - 1]);
      p[k] = Math.min(p[k - 1], mass + (1 - mass) * cdf(z));
    }
    for (let k = 9; k <= 16; ++k) {
      const z = score(f, fit.high[k - 9]) + score(f, offset[k - 2]);
      p[k] = Math.min(p[k - 1], mass * cdf(z));
    }
    return p;
  }

  function binsFromTails(p) {
    return p.slice(0, -1).map((v, i) => v - p[i + 1]);
  }

  function counts(n, event, tie, day1, mode = curveData.defaultMode) {
    const f = countFeatures(n, event, tie, day1, mode);
    const mass = highCut(n, event, tie, day1, mode);
    return binsFromTails(countTails(countDistributions.middle, f, mass));
  }

  function distribution(n, event, tie, day1, mode, direction) {
    const fit = countDistributions[direction];
    const row = cutLines(n, event, tie, day1, mode);
    const p = direction === "upper" ? row.upper : Math.max(0, 1 - row.threeLoss - row.below);

    const f = countFeatures(n, event, tie, day1, mode);
    const [, x, t, d, z, w] = f, m = f[27], rounds = 3 * z + 12;
    const tails = countTails(fit, f, p);
    const middle = countTails(countDistributions.middle, f, row.combined);
    const bound = direction === "upper" ? Math.min : Math.max;
    for (let k = 1; k <= 16; ++k) tails[k] = bound(tails[k], middle[k]);
    const bins = binsFromTails(tails);

    const base = score(f, fit.risk.slice(0, f.length));
    const terms = fit.risk.slice(f.length, f.length + 5);
    const offsets = fit.risk.slice(f.length + 5);
    const conditional = bins.map((_, k) => {
      if (k < 8 && !w && fit.belowEight) {
        const a = 2 * x + .8;
        return probit([
          1, a, tie - 20, d, rounds - 14, +(rounds === 15), m, Math.min(7 - k, 4), +(k === 7)
        ], fit.belowEight);
      }
      const q = (k - 8) / 4;
      return cdf(base + score([q, q * q, q * x, q * t, q * z], terms) + offsets[k]);
    });

    return { counts: bins, conditional };
  }

  return { counts, overflow, pooledOverflow, cutLines, distribution };
})();
