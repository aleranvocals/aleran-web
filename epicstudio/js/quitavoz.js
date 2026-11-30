'use strict';
/* EpicStudio Lite · Áleran Vocals
 * Quitar la voz de una canción en el propio navegador (Demucs, modelo htdemucs_6s).
 * Con PUBLICADO = false solo se ve en localhost y preparar-publicacion.js no sube nada de esta función.
 * Para activarla en la web, mira «Quitar la voz» en el TRASPASO. */
(function () {
  const PUBLICADO = true;
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  const REV = '953d0a9e46fd364860c9413ee4c7a9aa4fbcae4b';
  const ORIGEN = local ? new URL('modelo-ia/', document.baseURI).href : 'https://huggingface.co/Andremi/audioweb-models/resolve/' + REV + '/';
  const MOTOR = new URL('vendor/ort/1.31.1/', document.baseURI).href;
  const ARCHIVOS = [
    { papel: 'modelo', nombre: 'demucs_htdemucs_6s_s78_fp16w_ca.onnx', url: ORIGEN + 'demucs_htdemucs_6s_s78_fp16w_ca.onnx', bytes: 55439704, sha256: '05079e586874d966ceb1b8bca286f38f78d5602ed2c51d475a4092839891e0d5' },
    { papel: 'motor', nombre: 'ort-1.31.1-asyncify.wasm', url: MOTOR + 'ort-wasm-simd-threaded.asyncify.wasm', bytes: 28747738, sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec' },
  ];
  const CARPETA = 'quitavoz-2', MAX_MIN = 10, MAX_MIN_MOVIL = 5;
  const version = (() => { const s = document.currentScript && document.currentScript.src, m = s && s.match(/\?v=[\d.]+/); return m ? m[0] : ''; })();
  const movil = !!(navigator.userAgentData && navigator.userAgentData.mobile) || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const pocaMemoria = movil || (navigator.deviceMemory && navigator.deviceMemory <= 4);

  /** qué puede hacer este equipo con una canción de `seg` segundos: { gpu, movil, minCpu } o { motivo } si no se puede */
  async function equipo(seg) {
    if (!window.isSecureContext || !/^https?:$/.test(location.protocol)) return { motivo: 'Esto solo funciona con la página abierta desde la web, no desde un archivo.' };
    if (typeof WebAssembly === 'undefined' || typeof Worker === 'undefined') return { motivo: 'Este navegador no es compatible. Prueba con Chrome o Edge actualizados en un ordenador.' };
    const max = pocaMemoria ? MAX_MIN_MOVIL : MAX_MIN;
    if (seg > max * 60 + 1) return { motivo: 'La canción es demasiado larga: en este dispositivo, el máximo son ' + max + ' minutos, para que no se quede sin memoria.' };
    let ad = null;
    try { ad = navigator.gpu ? await Promise.race([navigator.gpu.requestAdapter(), new Promise((r) => setTimeout(() => r(null), 5000))]) : null; } catch (e) { /* sin gráfica */ }
    // en el PC de Áleran, que es rápido, cada trozo tarda de 6,5 a 12,6 s según lo ocupado que esté: se cuenta lo peor
    return { gpu: !!ad && !(ad.info && ad.info.isFallbackAdapter), movil, minCpu: Math.max(1, Math.ceil(Math.ceil(seg * 44100 / 257985) * 12.6 / 60)) };
  }
  async function guardado() {
    try {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle(CARPETA);
      for (const a of ARCHIVOS) if ((await (await d.getFileHandle(a.nombre)).getFile()).size !== a.bytes) return false;
      return true;
    } catch (e) { return false; }
  }
  /** más de dos canales (5.1…): el navegador los mezcla a estéreo sin perder el central */
  async function aEstereo(buffer) {
    if (buffer.numberOfChannels <= 2) return buffer;
    const o = new OfflineAudioContext(2, buffer.length, buffer.sampleRate), s = o.createBufferSource();
    s.buffer = buffer; s.connect(o.destination); s.start(); return o.startRendering();
  }

  /** Empieza a separar. Devuelve { promesa, cancelar }.
   *  Si la gráfica falla o se queda parada, cierra el Worker, avisa con { tipo: 'cambio' } y empieza de cero con el procesador. */
  function separar(buffer, aviso, gpu) {
    let w = null, hecho = false, quieto = 0, limite = 60 + buffer.duration, calculando = false, fuente = null, antes = performance.now(), res, rej;
    const promesa = new Promise((a, b) => { res = a; rej = b; });
    const cerrar = () => { if (w) { w.terminate(); w = null; } };
    const fin = (f, x) => { if (hecho) return; hecho = true; clearInterval(vigia); cerrar(); f(x); };
    const error = (clase, texto) => Object.assign(new Error(texto), { clase });
    let modo = gpu ? 'webgpu' : 'wasm';
    const fallar = (e) => {
      if (hecho) return;
      if (!fuente) return fin(rej, error('memoria', 'No se ha podido preparar el audio.')); // aún se estaba pasando a estéreo
      if (modo === 'webgpu' && e.clase === 'calculo') {
        console.warn('Quitar la voz: la tarjeta gráfica ha fallado; sigue el procesador.', e.message);
        cerrar(); modo = 'wasm'; aviso({ tipo: 'cambio' }); arrancar();
      } else fin(rej, e);
    };
    // vigilante: cuenta los segundos sin noticias. Con el equipo suspendido o la pestaña dormida, cada salto cuenta 10 s como mucho
    const vigia = setInterval(() => {
      const t = performance.now(); quieto += Math.min(10, (t - antes) / 1000); antes = t;
      if (quieto > limite) { quieto = 0; fallar(calculando ? error('calculo', 'El cálculo se ha quedado parado.') : error('red', 'La carga se ha quedado parada.')); }
    }, 2000);
    const largo = 60 + buffer.duration; // preparar el audio y terminar depende de lo que dure la canción
    function arrancar() {
      quieto = 0; limite = 90; calculando = false;
      let este = null;
      try {
        const canales = []; for (let c = 0; c < Math.min(2, fuente.numberOfChannels); c++) canales.push(fuente.getChannelData(c).slice());
        este = w = new Worker(new URL('js/quitavoz-worker.js' + version, document.baseURI), { type: 'module' });
        w.onmessage = (e) => {
          if (w !== este || hecho) return;
          const m = e.data; quieto = 0; if (m.tipo === 'modo') calculando = true;
          if (m.tipo === 'avance') limite = m.n >= m.de ? largo : modo === 'webgpu' ? (m.calculado ? 90 : largo + 120) : 600; // con un principio en silencio, la gráfica aún no ha arrancado
          else if (m.tipo === 'modo') limite = largo + (modo === 'webgpu' ? 120 : 600);
          else if (m.tipo === 'fase') limite = largo + (m.fase === 'audio' ? (modo === 'webgpu' ? 120 : 600) : 0);
          else limite = 90; // descarga o espera a otra pestaña (el Worker corta a los 45 s sin datos)
          if (m.tipo === 'listo') fin(res, m);
          else if (m.tipo === 'error') fallar(error(m.clase, m.mensaje));
          else aviso(m);
        };
        w.onerror = (e) => { if (w === este) { e.preventDefault(); fallar(error(calculando ? 'calculo' : 'red', e.message || 'No se ha podido cargar el separador.')); } };
        w.onmessageerror = () => { if (w === este) fallar(error('memoria', 'No se ha podido pasar el audio.')); };
        w.postMessage({ canales, sr: fuente.sampleRate, cfg: { modo, archivos: ARCHIVOS, motor: MOTOR } }, canales.map((x) => x.buffer));
      } catch (e) { fin(rej, error('memoria', e.message)); }
    }
    aEstereo(buffer).then((b) => { fuente = b; if (!hecho) arrancar(); }, (e) => fin(rej, error('memoria', e.message)));
    return { promesa, cancelar() { fin(rej, Object.assign(new Error('Cancelado.'), { cancelado: true })); } };
  }
  window.QuitaVoz = { visible: PUBLICADO || local, MB: Math.round(ARCHIVOS.reduce((s, a) => s + a.bytes, 0) / 1e6), equipo, guardado, separar };
})();
