try {
  var t = localStorage.getItem("ac.theme");
  if (t === "dark" || (!t && matchMedia("(prefers-color-scheme: dark)").matches)) document.documentElement.classList.add("dark");
  if (localStorage.getItem("ac.dir") === "rtl") document.documentElement.dir = "rtl";
} catch (e) {}
