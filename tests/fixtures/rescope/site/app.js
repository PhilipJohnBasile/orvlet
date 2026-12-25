// Renders whatever data sections this viewer was given (window.ORVLET_SITE_DATA).
(function () {
  var data = window.ORVLET_SITE_DATA || {};
  var app = document.getElementById("app");
  ["orders", "pipeline", "notes"].forEach(function (id) {
    if (!(id in data)) {
      var p = document.createElement("p");
      p.id = "absent-" + id;
      p.textContent = id + " is not shared with you.";
      app.appendChild(p);
      return;
    }
    var value = data[id];
    var section = document.createElement("section");
    section.id = "sec-" + id;
    section.dataset.rows = Array.isArray(value) ? String(value.length) : "";
    var h = document.createElement("h2");
    h.textContent = id;
    var pre = document.createElement("pre");
    pre.textContent = JSON.stringify(value);
    section.appendChild(h);
    section.appendChild(pre);
    app.appendChild(section);
  });
  document.body.dataset.ready = "1";
})();
