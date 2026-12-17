// Applique le thème avant le premier rendu (évite le flash clair/sombre). Fichier externe : compatible CSP stricte.
(function () {
  try {
    var t = JSON.parse(localStorage.getItem('slt.theme') || '"system"');
    var dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
  } catch (e) {}
})();
