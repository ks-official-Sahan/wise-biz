// Renders the state the till pushes. Text goes in through textContent only; nothing from the till is ever parsed as HTML.
(function () {
  var $ = function (id) {
    return document.getElementById(id);
  };
  var fmtCache = {};
  function money(minor, currency) {
    var f = fmtCache[currency];
    if (!f) {
      f = new Intl.NumberFormat(undefined, { style: "currency", currency: currency });
      fmtCache[currency] = f;
    }
    var digits = f.resolvedOptions().maximumFractionDigits;
    return f.format(minor / Math.pow(10, digits));
  }
  // Black on white with a 4-module quiet zone whatever the theme: scanners need the contrast.
  function drawQr(qr) {
    var canvas = $("qr-code");
    var side = qr.size + 8;
    var px = Math.max(
      1,
      Math.floor(Math.min(window.innerHeight * 0.5, window.innerWidth * 0.4) / side),
    );
    canvas.width = canvas.height = side * px;
    var g = canvas.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = "#000000";
    for (var r = 0; r < qr.rows.length; r++)
      for (var k = 0; k < qr.rows[r].length; k++)
        g.fillRect((4 + qr.rows[r][k][0]) * px, (4 + r) * px, qr.rows[r][k][1] * px, px);
  }
  function render(state) {
    $("qr").hidden = !(state && state.qr);
    var ul = $("lines");
    ul.textContent = "";
    if (!state) {
      $("message").textContent = "Welcome";
      $("total").textContent = "";
      $("change-row").hidden = true;
      $("link").textContent = "";
      window.__lastStateAt = Date.now();
      return;
    }
    $("message").textContent = state.message || "";
    for (var i = 0; i < state.lines.length; i++) {
      var l = state.lines[i];
      var li = document.createElement("li");
      var q = document.createElement("span");
      q.className = "qty";
      q.textContent = l.qty + " ×";
      var n = document.createElement("span");
      n.className = "name";
      n.textContent = l.name;
      var t = document.createElement("span");
      t.textContent = money(l.totalMinor, state.currency);
      li.appendChild(q);
      li.appendChild(n);
      li.appendChild(t);
      ul.appendChild(li);
    }
    $("total").textContent = money(state.totalMinor, state.currency);
    $("change-row").hidden = !(state.changeMinor > 0);
    $("change").textContent = money(state.changeMinor, state.currency);
    $("link").textContent = state.qrUrl || "";
    if (state.qr) {
      drawQr(state.qr);
      $("qr-amount").textContent = money(state.qr.amountMinor, state.currency);
    }
    window.__lastStateAt = Date.now();
  }
  render(null);
  if (window.wiseDisplay) window.wiseDisplay.onState(render);
})();
