try {
  document.documentElement.dataset.theme = localStorage.theme ||
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
} catch (e) { document.documentElement.dataset.theme = "light"; }
