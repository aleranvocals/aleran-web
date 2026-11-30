/* EpicStudio Lite · Áleran Vocals
 * Quitar la voz: Worker con Demucs (htdemucs_6s). Cada Worker usa un solo modo: la tarjeta gráfica (WebGPU) o el procesador.
 * Si la gráfica falla, quitavoz.js cierra este Worker y abre otro con el procesador, para empezar con la memoria limpia.
 * La canción no sale del dispositivo: solo se descargan el modelo y el motor. */
const DSP = import('./quitavoz-dsp.js' + self.location.search); // con su ?v=, para no usar una versión vieja de la caché
const CARPETA = 'quitavoz-2', SIN_DATOS = 45000;
const decir = (m, t) => self.postMessage(m, t || []);
/** clase: 'red' (descarga), 'calculo' (gráfica o procesador; con la gráfica se prueba el procesador) o 'memoria' */
const fallo = (clase, texto) => Object.assign(new Error(texto), { clase });

// El modelo se guarda en los archivos privados del navegador (OPFS). Cache Storage no vale: falla con archivos de unos 300 MB o más.
async function carpeta() { return (await navigator.storage.getDirectory()).getDirectoryHandle(CARPETA, { create: true }); }
async function guardar(dir, nombre, datos) {
  // los await hacen falta en Safari antiguo, donde estas funciones son asíncronas
  const h = await (await dir.getFileHandle(nombre, { create: true })).createSyncAccessHandle(); // si otra pestaña lo usa, falla aquí y no se toca
  let bien = false;
  try {
    await h.truncate(0);
    for (let p = 0; p < datos.length;) { const n = await h.write(datos.subarray(p, p + 8388608), { at: p }); if (!n) throw new Error('sin espacio'); p += n; }
    await h.flush(); bien = true;
  } finally { await h.close(); if (!bien) { try { await dir.removeEntry(nombre); } catch (e) { /* se comprueba al leerlo */ } } }
}
async function huella(datos) { const h = new Uint8Array(await crypto.subtle.digest('SHA-256', datos)); return [...h].map((b) => b.toString(16).padStart(2, '0')).join(''); }
/** lee el archivo guardado si está entero; si no, null */
async function leer(dir, a) {
  try {
    const f = await (await dir.getFileHandle(a.nombre)).getFile();
    if (f.size !== a.bytes) return null;
    const d = new Uint8Array(await f.arrayBuffer());
    return await huella(d) === a.sha256 ? d : null;
  } catch (e) { return null; }
}
async function descargar(a, avisa) {
  const corte = new AbortController(); let reloj = 0, parado = false;
  const espera = () => { clearTimeout(reloj); reloj = setTimeout(() => { parado = true; corte.abort(); }, SIN_DATOS); };
  try {
    espera();
    const r = await fetch(a.url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: corte.signal });
    if (!r.ok) throw fallo('red', 'El servidor ha respondido con un error (' + r.status + ').');
    const d = new Uint8Array(a.bytes), lector = r.body.getReader(); let p = 0, ult = 0;
    for (;;) {
      const { done, value } = await lector.read(); if (done) break;
      espera();
      if (p + value.length > a.bytes) throw fallo('red', 'El archivo descargado no es el esperado.');
      d.set(value, p); p += value.length;
      if (performance.now() - ult > 250) { ult = performance.now(); avisa(p); }
    }
    if (p !== a.bytes) throw fallo('red', 'La descarga se ha cortado.');
    if (await huella(d) !== a.sha256) throw fallo('red', 'El archivo descargado está dañado.');
    return d;
  } catch (e) {
    if (parado) throw fallo('red', 'La descarga se ha quedado parada.');
    if (e.clase) throw e;
    if (e instanceof RangeError) throw fallo('memoria', 'No hay memoria suficiente.');
    throw fallo('red', 'No hay conexión o se ha cortado.');
  } finally { clearTimeout(reloj); }
}
/** con candado entre pestañas (si el navegador los tiene): dos a la vez no descargan ni escriben el mismo archivo */
async function traer(a, hecho, total) {
  const trabajo = async () => {
    let dir = null; try { dir = await carpeta(); } catch (e) { /* navegador sin almacén de archivos: se descarga cada vez */ }
    const g = dir && await leer(dir, a);
    if (g) { decir({ tipo: 'descarga', hecho: hecho + a.bytes, total, guardado: true }); return g; }
    const d = await descargar(a, (p) => decir({ tipo: 'descarga', hecho: hecho + p, total }));
    decir({ tipo: 'descarga', hecho: hecho + a.bytes, total });
    try { if (!dir) throw new Error('sin almacén'); await guardar(dir, a.nombre, d); } catch (e) { if (!dir || !(await leer(dir, a))) decir({ tipo: 'sinEspacio' }); }
    return d;
  };
  if (!navigator.locks) return trabajo();
  const latido = setInterval(() => decir({ tipo: 'esperando' }), 5000); // otra pestaña lo está descargando: que el vigilante no crea que esto se ha colgado
  try { return await navigator.locks.request('quitavoz-' + a.nombre, () => { clearInterval(latido); return trabajo(); }); } finally { clearInterval(latido); }
}

self.onmessage = async (ev) => {
  const { canales, sr, cfg } = ev.data;
  try {
    let Q, ort;
    const total = cfg.archivos.reduce((s, a) => s + a.bytes, 0), datos = {}; let hecho = 0;
    for (const a of cfg.archivos) { datos[a.papel] = await traer(a, hecho, total); hecho += a.bytes; }
    // se cargan antes los dos módulos del motor: si falla la conexión, es un fallo de red y no de la tarjeta gráfica
    try { await DSP; Q = self.QuitaVozDSP; ort = await import(cfg.motor + 'ort.webgpu.min.mjs'); await import(cfg.motor + 'ort-wasm-simd-threaded.asyncify.mjs'); } catch (e) { console.error(e); throw fallo('red', 'No se ha podido descargar el motor.'); }
    decir({ tipo: 'modo', modo: cfg.modo });
    ort.env.wasm.wasmPaths = cfg.motor; ort.env.wasm.wasmBinary = datos.motor; ort.env.wasm.numThreads = 1; ort.env.logLevel = 'error';
    // lazyRelease es el modo que menos memoria de la gráfica reserva (2,0 GB; bucket 2,2 y simple 2,5) y tarda casi lo mismo; disabled falla
    const sesion = await ort.InferenceSession.create(datos.modelo, { executionProviders: [cfg.modo === 'webgpu' ? { name: 'webgpu', storageBufferCacheMode: 'lazyRelease' } : 'wasm'] });
    datos.modelo = datos.motor = null;
    const t0 = performance.now(); let t1 = 0;
    const res = await Q.separar(canales, sr, async (mez, X) => {
      if (!t1) t1 = performance.now();
      const sal = await sesion.run({ mix: new ort.Tensor('float32', mez, [1, 2, Q.TROZO]), spec: new ort.Tensor('float32', X, [1, 2, Q.BINS, Q.T, 2]) });
      const r = { freq: await sal.freq.getData(), time: await sal.time.getData() };
      for (const t of [sal.freq, sal.time]) if (t.dispose) t.dispose();
      return r;
    }, (n, de) => decir({ tipo: 'avance', n, de, calculado: !!t1, ms: performance.now() - (t1 || t0) }), { fase: (f) => decir({ tipo: 'fase', fase: f }) });
    decir({ tipo: 'listo', modo: cfg.modo, pista: res.pista, ms: performance.now() - t0 }, [...new Set(res.pista.map((x) => x.buffer))]);
  } catch (e) {
    const memoria = e instanceof RangeError || /out of memory|allocation failed|memory access/i.test((e && e.message) || '');
    decir({ tipo: 'error', clase: e.clase || (memoria && cfg.modo === 'wasm' ? 'memoria' : 'calculo'), mensaje: (e && e.message) || String(e) });
  }
};
