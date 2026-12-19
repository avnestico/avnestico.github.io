(() => {
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  const bands = [
    { key: "below", label: "X-2-2", color: "#000000" },
    { key: "threeLoss", label: "X-3-0", color: "#880055" },
    { key: "twoLossOneTie", label: "X-2-1", color: "#117733" },
    { key: "exact", label: "X-1-2", color: "#332288" },
    { key: "upper", label: "X-0-3", color: "#9944FF" }
  ];

  function bandRecord({ key, label }, rounds) {
    return label.replace("X", rounds - (key === "below" ? 4 : 3));
  }

  function cutRange(min, max, ...settings) {
    const values = Array.from({ length: max - min + 1 }, (_, i) =>
      swissModel.cutLines(min + i, ...settings)
    );
    // Determine which cut lines to display
    const visible = bands.filter(({ key }) => values.some(row => row[key] >= .001));
    return { visible, at: n => values[n - min] };
  }

  function tooltipLabels(row) {
    const labels = {}, whole = [];
    let total = 0, hasSmall = false;
    for (const { key } of bands) {
      const p = row[key];
      if (p < .001) continue;
      if (p < .005) {
        labels[key] = "<1%";
        hasSmall = true;
      } else {
        const raw = p * 100, units = Math.round(raw);
        whole.push({ key, raw, units });
        total += units;
      }
    }

    // Round to 100% (99% allowed with "<1%")
    const target = hasSmall && total < 100 ? 99 : 100;
    while (total !== target) {
      const step = total < target ? 1 : -1;
      const candidates = whole.filter(d => d.units + step >= 1);
      if (!candidates.length) break;
      const best = candidates.reduce((a, b) =>
        step * (a.raw - a.units) >= step * (b.raw - b.units) ? a : b
      );
      best.units += step;
      total += step;
    }
    for (const { key, units } of whole) labels[key] = units + "%";
    return labels;
  }

  // Smooth transitions for ungrouped bars
  function groupCounts(counts, conditional, capacity) {
    const bins = counts.map((p, k) => {
      const show = k === 7 || k === 8 || Math.round(p * 100) > 0;
      const t = clamp((p - .00025) / .00475, 0, 1);
      return {
        k, end: k, p, risk: conditional[k], show, weight: show ? 1 : t * t * (3 - 2 * t),
        label: k === 16 ? "≥16" : String(k)
      };
    });
    const visible = bins.filter(b => b.show);
    if (visible.length < capacity) {
      const spare = capacity - visible.length;
      const partial = bins.filter(b => !b.show && b.weight > 0);
      let extra = d3.sum(partial, b => b.weight) - spare;
      if (extra > 0) {
        let deficit = partial.length - spare - extra;
        for (const b of partial.sort((a, b) => a.weight - b.weight)) {
          const gap = 1 - b.weight, trim = Math.min(b.weight, extra * gap / deficit);
          b.weight -= trim;
          extra -= trim;
          deficit -= gap;
          if (extra <= 1e-12) break;
        }
      }
      return { bins, grouped: false };
    }

    // Group outer bars while keeping 7 and 8 separate
    let first = 0, best = -1;
    const minStart = Math.max(0, 9 - capacity);
    const maxStart = Math.min(7, counts.length - capacity);
    for (let start = minStart; start <= maxStart; ++start) {
      const mass = d3.sum(counts.slice(start, start + capacity));
      if (mass > best) {
        best = mass;
        first = start;
      }
    }
    const last = first + capacity - 1;
    const groups = bins.slice(first, last + 1);

    function tail(k, end, label) {
      return {
        k, end, label, p: d3.sum(counts.slice(k, end + 1)), show: true, weight: 1,
        risk: swissModel.pooledOverflow(counts, conditional, k, end)
      };
    }

    if (first > 0) groups[0] = tail(0, first, "≤" + first);
    groups[groups.length - 1] = tail(last, counts.length - 1, "≥" + last);
    return { bins: groups, grouped: true };
  }

  // Flexible margins for grouped bars
  function groupMargins(counts, bins) {
    const first = bins[0].end, last = bins.at(-1).k;
    function margin(entering, leaving) {
      if (!entering || !leaving) return 0;
      return clamp(1 + Math.log(entering / leaving) / 1.8, 0, 1);
    }
    const left = last > 8 ? margin(counts[first - 1], counts[last]) : 0;
    const right = first < 7 ? margin(counts[last + 1], counts[first]) : 0;
    return [left, right];
  }

  function distributionDirection({ upper, twoLossOneTie, threeLoss }) {
    const cutoff = .001;
    if (threeLoss >= cutoff) return "lower";
    if (twoLossOneTie >= cutoff) return null;
    return upper >= cutoff ? "upper" : null;
  }

  const byId = id => document.getElementById(id);
  const number = n => n.toLocaleString("en-US");
  const entrants = byId("entrants");
  const slider = byId("entrants_slider");
  const roundsSlider = byId("rounds");
  const tie = byId("tie_rate");
  const day1 = byId("day1_tie_rate");
  const modes = document.querySelectorAll('input[name="mode"]');
  const events = document.querySelectorAll('input[name="event_type"]');
  const plot = byId("plot");
  const tip = byId("tooltip");
  const svg = d3.select("#plot svg");
  const tickSize = 6;
  let settings, x, y, lastKey, range, locator, selectedLine;

  function bandRows(parent) {
    const rows = d3.select(parent)
      .selectAll(".result")
      .data(bands)
      .join("div")
      .attr("class", "result");

    rows.append("span")
      .attr("class", "swatch")
      .attr("aria-hidden", "true")
      .style("background-color", d => d.color);

    rows.append("span")
      .attr("class", "band-record");

    return rows;
  }

  bandRows(byId("cut_legend"));
  const tooltipTitle = d3.select(tip).append("strong");
  const tooltipValues = bandRows(tip).append("strong");
  let dragging = false;

  let current = +entrants.value;
  let mode = curveData.defaultMode;
  let eventType = "open";
  const defaultRates = { open: [15, 75], worlds: [12, 30] };
  const presets = { ...defaultRates };

  function syncControls() {
    events.forEach(button => {
      button.checked = button.value === eventType;
    });
    modes.forEach(button => {
      button.checked = button.value === mode;
    });

    [tie.value, day1.value] = presets[eventType];
    const name = eventType[0].toUpperCase() + eventType.slice(1);
    [tie, day1].forEach((control, i) => {
      const message = name + " default: " + defaultRates[eventType][i] + "%";
      byId(control.id + "_tip").textContent = message;
    });
  }

  const area = byId("distribution");
  const bars = byId("bars");
  const overflow = byId("overflow_values");
  let chartWidth = plot.clientWidth, available = bars.clientWidth;
  let previousDistribution;

  // Reuse bar elements
  const columns = Array.from({ length: 17 }, () => {
    const bucket = document.createElement("div");
    bucket.className = "bucket";
    bucket.setAttribute("role", "listitem");
    bucket.innerHTML = '<div class="column"><span></span><div class="bar"></div></div>' +
      '<strong></strong>';
    bars.append(bucket);
    const risk = document.createElement("span");
    risk.setAttribute("role", "listitem");
    overflow.append(risk);
    const column = bucket.firstElementChild;
    return {
      bucket,
      column,
      value: column.firstElementChild,
      label: bucket.lastElementChild,
      risk
    };
  });

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function setAttribute(node, name, value) {
    if (node.getAttribute(name) === value) return;
    if (value === null) node.removeAttribute(name);
    else node.setAttribute(name, value);
  }

  function renderDistribution() {
    const width = chartWidth;
    const capacity = width < 475 ? 7 : width < 630 ? 8 : width < 805 ? 10 : 12;
    const row = range.at(current);
    const direction = distributionDirection(row);

    const top = direction === "lower" ? "twoLossOneTie"
      : direction === "upper" ? "upper" : "exact";
    const i = bands.findIndex(band => band.key === top);

    const line = bandRecord(bands[i], +roundsSlider.value);
    const next = bandRecord(bands[i - 1], +roundsSlider.value);
    setText(byId("count_entrants"), "(" + number(current) + " Entrants)");
    if (!previousDistribution || previousDistribution.line !== line) {
      byId("count_record").style.color = bands[i].color;
      byId("count_record").textContent = line;
      byId("overflow_record").style.color = bands[i - 1].color;
      byId("overflow_record").textContent = next;
      bars.style.setProperty("--bar-color", bands[i].color);
    }

    const distribution = direction ? swissModel.distribution(current, ...settings, direction) : {
      counts: swissModel.counts(current, ...settings),
      conditional: swissModel.overflow(current, ...settings)
    };
    const { counts, conditional } = distribution;
    const { bins, grouped } = groupCounts(counts, conditional, capacity);

    const [left, right] = grouped && capacity === 7 ? groupMargins(counts, bins) : [0, 0];
    const slots = left + right + d3.sum(bins, b => b.weight);
    const padding = left || right ? 100 * left / slots + "% " + 100 * right / slots + "%" : "";
    bars.style.paddingInline = overflow.style.paddingInline = padding;
    const max = d3.max(bins, b => b.p);
    const slotSize = Math.max(10, Math.floor((available / slots - 2) / 2.62));

    const format = p => Math.round(100 * p) + "%";
    const players = b =>
      b.label + (b.label === "1" ? " player" : " players") + " at " + line + " or better";

    const nearby = previousDistribution && previousDistribution.width === width &&
      Math.abs(previousDistribution.n - current) <= Math.ceil(+slider.max * .02);
    const moving = !!nearby && eventType === previousDistribution.eventType &&
      line === previousDistribution.line && !grouped && !previousDistribution.grouped;

    area.classList.toggle("moving", moving);
    area.style.setProperty("--count-columns", bins.map(b => b.weight + "fr").join(" "));
    area.style.setProperty("--slot-size", slotSize + "px");
    previousDistribution = { n: current, line, width, grouped, eventType };

    columns.forEach(({ bucket, column, value, label, risk }, index) => {
      const b = bins[index];
      if (bucket.hidden !== !b) bucket.hidden = risk.hidden = !b;
      if (!b) return;
      bucket.classList.toggle("high", b.k >= 8);
      bucket.classList.toggle("high-start", b.k === 8);
      risk.classList.toggle("high", b.k >= 8);
      setAttribute(bucket, "aria-hidden", b.show ? null : "true");
      setAttribute(risk, "aria-hidden", b.show ? null : "true");
      if (!b.show) return;

      setAttribute(bucket, "aria-label", players(b) + ", " + format(b.p));
      setText(value, format(b.p));
      setText(label, b.label);
      setText(risk, format(b.risk));
      column.style.setProperty("--bar-share", b.p / max);
    });
  }

  function drawCutChart(min, max) {
    const width = Math.min(800, Math.max(455, plot.clientWidth));
    const height = Math.max(330, width / 2);
    const margin = { top: 10, right: 24, bottom: 55, left: 75 };
    const innerWidth = width - margin.left - margin.right;
    const innerHeight = height - margin.top - margin.bottom;
    svg.selectAll("*").remove();
    svg.attr("viewBox", [0, 0, width, height]);

    const fills = svg.append("g");
    const g = svg.append("g")
      .attr("transform", "translate(" + margin.left + "," + margin.top + ")");

    const xScale = d3.scaleLinear()
      .domain([min, max])
      .range([0, innerWidth]);

    const yScale = d3.scaleLinear()
      .domain([0, 100])
      .range([innerHeight, 0]);

    const ceilLog = Math.log2(max);
    const ticks = { 7: 5, 8: 10, 9: 25, 10: 50, 11: 100, 12: 250, 13: 500 };
    let step = ticks[ceilLog];
    const labelWidth = max >= 1000 ? 54 : 36;
    while ((max - min) / step * labelWidth > innerWidth) step *= 2;

    function values(interval) {
      return d3.range(Math.ceil(min / interval) * interval, max + 1, interval);
    }

    const axisCount = width < 610 ? 5 : 10;
    const grid = g.append("g")
      .attr("stroke", "white")
      .attr("stroke-opacity", .28);

    grid.selectAll(".horizontal")
      .data(yScale.ticks(axisCount).filter(v => v > 0 && v < 100))
      .join("line")
      .attr("x2", innerWidth)
      .attr("y1", yScale)
      .attr("y2", yScale);

    grid.selectAll(".vertical")
      .data(values(step * 2))
      .join("line")
      .attr("x1", xScale)
      .attr("x2", xScale)
      .attr("y2", innerHeight);

    g.append("g")
      .attr("transform", "translate(0," + innerHeight + ")")
      .call(d3.axisBottom(xScale).tickSize(tickSize).tickValues(values(step)));

    g.append("g")
      .call(d3.axisLeft(yScale).tickSize(tickSize).ticks(axisCount).tickFormat(v => v + "%"));

    svg.append("text")
      .attr("x", width / 2)
      .attr("y", height - 10)
      .attr("text-anchor", "middle")
      .text("Entrants");

    svg.append("text")
      .attr("transform", "rotate(-90)")
      .attr("x", -height / 2)
      .attr("y", 20)
      .attr("text-anchor", "middle")
      .text("Cut Probability (%)");

    svg.selectAll("text")
      .style("font-size", "18px");

    x = d3.scaleLinear([min, max], [margin.left, width - margin.right]);
    y = d3.scaleLinear([0, 1], [height - margin.bottom, margin.top]);

    range = cutRange(min, max, ...settings);

    d3.selectAll("#cut_legend .band-record, #tooltip .band-record")
      .text(d => bandRecord(d, +roundsSlider.value));

    d3.selectAll("#cut_legend .result")
      .property("hidden", d => !range.visible.includes(d));

    // Stacked cut probabilities
    const stride = Math.max(1, Math.floor((max - min) / innerWidth));
    const entrantCounts = d3.range(min, max, stride).concat(max);
    const keys = bands.map(b => b.key).reverse();
    const stack = d3.stack().keys(keys)(entrantCounts.map(n => range.at(n)));
    const area = d3.area()
      .x((_, i) => x(entrantCounts[i]))
      .y0(d => y(d[0]))
      .y1(d => y(d[1]));

    fills.selectAll("path")
      .data(stack)
      .join("path")
      .attr("fill", (_, i) => bands[keys.length - 1 - i].color)
      .attr("d", area);

    selectedLine = svg.append("line")
      .attr("aria-hidden", "true")
      .attr("y1", y(0))
      .attr("y2", y(1))
      .attr("stroke", "#606060")
      .attr("stroke-opacity", .75)
      .attr("stroke-width", 2)
      .attr("pointer-events", "none");

    locator = svg.append("g")
      .attr("aria-hidden", "true")
      .attr("pointer-events", "none");

    locator.append("line")
      .attr("y1", y(0))
      .attr("y2", y(1))
      .attr("stroke", "white")
      .attr("stroke-width", 3);

    locator.append("line")
      .attr("y1", y(0))
      .attr("y2", y(1))
      .attr("stroke", "black")
      .attr("stroke-width", 1.5)
      .attr("stroke-dasharray", "5 4");
  }

  function update(n, typing = false) {
    current = clamp(Math.round(n), 65, 8192);
    const rounds = Math.ceil(Math.log2(current)) + 2;
    const max = 2 ** (rounds - 2);
    const min = max / 2 + 1;
    const day1Rounds = rounds === 9 ? 7 : rounds === 15 ? 9 : 8;
    settings = [eventType === "open" ? "regional" : eventType, +tie.value, +day1.value, mode];
    const key = [chartWidth, rounds, ...settings].join("/");
    if (key !== lastKey) {
      lastKey = key;
      tip.hidden = true;
      roundsSlider.value = rounds;
      byId("rounds_display").textContent = rounds;
      byId("tie_rate_display").textContent = tie.value + "%";
      byId("day1_tie_rate_display").textContent = day1.value + "%";
      [roundsSlider, tie, day1].forEach(sliderFill);
      byId("day1_record").textContent = (day1Rounds - 3) + "-2-0";
      byId("risk_record").textContent = (rounds - 3) + "-2-0";
      slider.min = min;
      slider.max = max;
      drawCutChart(min, max);
    }
    if (!typing) entrants.value = current;
    slider.value = current;
    presets[eventType] = [+tie.value, +day1.value];
    sliderFill(slider);
    selectedLine.attr("x1", x(current))
      .attr("x2", x(current));
    renderDistribution();
    if (!dragging) resetTooltip();
  }

  function showTooltip(n, p) {
    const row = range.at(n);
    const labels = tooltipLabels(row);
    locator.attr("transform", "translate(" + x(n) + ",0)");
    d3.select(tip)
      .selectAll(".result").property("hidden", d => row[d.key] < .001);
    setText(tooltipTitle.node(), number(n) + " Entrants");
    tooltipValues.each(function(d) {
      setText(this, labels[d.key] || "");
    });
    tip.hidden = false;
    const scale = chartWidth / svg.node().viewBox.baseVal.width;
    const px = x(n) * scale, py = y(p) * scale;
    const leftEdge = x(+slider.min) * scale;
    const rightEdge = x(+slider.max) * scale;
    const topEdge = y(1) * scale;
    const bottomEdge = y(0) * scale;
    const left = px + tip.offsetWidth + 14 < rightEdge ? px + 12 : px - tip.offsetWidth - 12;
    const top = py - tip.offsetHeight / 2;
    tip.style.left = clamp(left, leftEdge, rightEdge - tip.offsetWidth) + "px";
    tip.style.top = clamp(top, topEdge, bottomEdge - tip.offsetHeight) + "px";
  }

  function point(e) {
    const [sx, sy] = d3.pointer(e, svg.node());
    const pointerDown = e.type === "pointerdown";
    const axisTick = pointerDown && e.target.matches(".tick line");
    const left = x(+slider.min), right = x(+slider.max);
    const top = y(1), bottom = y(0);
    const onAxis = pointerDown && (
      (sx >= left - tickSize && sx <= left && sy >= top && sy <= bottom) ||
      (sy >= bottom && sy <= bottom + tickSize && sx >= left && sx <= right)
    );

    // Allow dragging outside chart bounds
    if (!dragging && !onAxis && !axisTick &&
      (e.target === svg.node() || sx <= left || sx >= right || sy <= top || sy >= bottom)) {
      resetTooltip();
      return;
    }
    if (pointerDown) {
      if (e.button !== 0 || dragging || e.target.matches("text")) return;
      plot.setPointerCapture(e.pointerId);
      dragging = true;
    }
    const n = axisTick && e.target.hasAttribute("y2")
      ? d3.select(e.target).datum()
      : clamp(Math.round(x.invert(sx)), +slider.min, +slider.max);
    if (dragging && n !== current) update(n);
    showTooltip(n, y.invert(sy));
  }

  function resetTooltip() {
    showTooltip(current, .5);
  }

  plot.addEventListener("pointerdown", point);
  plot.addEventListener("pointermove", point);

  plot.addEventListener("pointerleave", () => {
    if (!dragging) resetTooltip();
  });

  plot.addEventListener("lostpointercapture", e => {
    dragging = false;
    if (e.pointerType === "mouse" && plot.matches(":hover")) point(e);
    else resetTooltip();
  });

  modes.forEach(button => {
    button.addEventListener("change", () => {
      mode = button.value;
      syncControls();
      update(current);
    });
  });

  events.forEach(button => {
    button.addEventListener("change", () => {
      eventType = button.value;
      syncControls();
      update(current);
    });
  });

  const digits = /^[0-9]+$/;

  entrants.addEventListener("beforeinput", e => {
    const text = e.data ?? e.dataTransfer?.getData("text/plain");
    if (text && !digits.test(text)) e.preventDefault();
  });

  entrants.addEventListener("input", () => {
    if (entrants.validity.badInput || (entrants.value && !digits.test(entrants.value))) {
      entrants.value = current;
      return;
    }
    if (entrants.validity.valid && entrants.value) update(+entrants.value, true);
  });

  entrants.addEventListener("change", () => {
    update(digits.test(entrants.value) ? +entrants.value : current);
  });

  entrants.addEventListener("keydown", e => {
    if (e.key === "Enter") entrants.blur();
  });

  slider.addEventListener("input", () => {
    update(+slider.value);
  });

  roundsSlider.addEventListener("input", () => {
    const max = 2 ** (+roundsSlider.value - 2);
    update(Math.max(max / 2 + 1, Math.round(current * max / (+slider.max))));
  });

  for (const control of [tie, day1]) {
    control.addEventListener("input", () => {
      update(current);
    });
  }

  byId("about_button").addEventListener("click", () => {
    byId("about_modal").showModal();
  });

  document.querySelectorAll("dialog").forEach(dialog => {
    dialog.querySelector("[data-close]").addEventListener("click", () => {
      dialog.close();
    });
    dialog.addEventListener("click", e => {
      const box = dialog.getBoundingClientRect();
      if (e.target === dialog && (e.clientX < box.left || e.clientX > box.right ||
        e.clientY < box.top || e.clientY > box.bottom)) dialog.close();
    });
  });

  syncControls();
  update(current);
  const observer = new ResizeObserver(() => {
    const width = plot.clientWidth, space = bars.clientWidth;
    if (width === chartWidth && space === available) return;
    chartWidth = width;
    available = space;
    update(current, document.activeElement === entrants);
  });
  observer.observe(plot);
  observer.observe(bars);

  document.querySelector(".container").removeAttribute("inert");
})();
