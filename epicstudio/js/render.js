/* EpicStudio Lite · exportar rápido: la mezcla se calcula en Workers (varios núcleos) con el mismo código que suena en directo.
 * Pasos: 1) la voz, por trozos a la vez; 2) el resto de la mezcla, una sola vez; 3) picos, por trozos; 4) volumen final (solo limitador). */
(function () {
  'use strict';
  const D = window.VoxDSP;
  let url = null;
  function urlWorker() {
    if (!url) {
      const src = 'const D = (' + window.voxdspModule.toString() + ')();\n' +
        'onmessage = (e) => { const m = e.data, av = (p) => postMessage({ id: m.id, p }); try {\n' +
        '  let r, t;\n' +
        '  if (m.tipo === "voz") { r = D.trozoVoz(m.x, m.previas, m.fs, m.params, av); t = [r.buffer]; }\n' +
        '  else if (m.tipo === "mezcla") { r = D.premezcla(m.v, m.bl, m.br, m.cl, m.cr, m.fs, m.params, av); t = r.map((x) => x.buffer); }\n' +
        '  else if (m.tipo === "picos") { r = D.picosLimitador(m.L, m.R, m.previas, m.fs); t = [r.buffer]; }\n' +
        '  else if (m.tipo === "master") { r = D.masterizar(m.L, m.R, m.picos, m.fs, m.master, m.objetivo, m.lat, av); t = r.chans.map((x) => x.buffer); }\n' +
        '  else if (m.tipo === "picoReal") { r = D.linToDb(D.truePeak(m.chans)); }\n' +
        '  postMessage({ id: m.id, r }, t || []);\n' +
        '} catch (err) { postMessage({ id: m.id, error: String(err && err.message || err) }); } };';
      url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
    }
    return url;
  }
  // un núcleo libre para la página (y para la videollamada); en móviles, menos memoria a la vez
  function nucleos() {
    const n = navigator.hardwareConcurrency || 4, mem = navigator.deviceMemory || 8;
    const movil = /android|iphone|ipad|mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /mac/i.test(navigator.platform || ''));
    return Math.max(1, Math.min(n - 1, movil || mem <= 4 ? 2 : 6));
  }

  class Grupo {
    constructor(n) { this.ws = []; this.pend = new Map(); this.id = 0; this.roto = null; for (let i = 0; i < n; i++) this.ws.push(this._nuevo()); }
    _nuevo() {
      const w = new Worker(urlWorker()); w.libre = 0;
      w.onmessage = (e) => {
        const m = e.data, t = this.pend.get(m.id); if (!t) return;
        if (m.p !== undefined) { if (t.avisar) t.avisar(m.p); return; }
        this.pend.delete(m.id); if (m.error) t.rej(new Error(m.error)); else t.res(m.r);
      };
      w.onerror = (e) => { if (e.preventDefault) e.preventDefault(); this.cerrar(new Error(e.message || 'Falló un proceso de la exportación')); };
      return w;
    }
    pedir(i, m, transfer, avisar) {
      return new Promise((res, rej) => {
        if (this.roto) { rej(this.roto); return; }
        const id = ++this.id; this.pend.set(id, { res, rej, avisar });
        try { this.ws[i % this.ws.length].postMessage(Object.assign({ id }, m), transfer || []); } catch (e) { this.pend.delete(id); rej(e); }
      });
    }
    cerrar(err) {
      if (this.roto) return; this.roto = err || new Error('Cerrado');
      for (const w of this.ws) { try { w.terminate(); } catch (e) { /* ya cerrado */ } }
      const p = [...this.pend.values()]; this.pend.clear(); for (const t of p) t.rej(this.roto);
    }
  }
  let actual = null;
  const cancelado = () => Object.assign(new Error('Exportación cancelada'), { name: 'Cancelado' });
  function cancelar() { if (actual) actual.cerrar(cancelado()); }

  /* o: { fs, params, voz (Float32Array o null), bl, br, cl, cr (o null), n (muestras sin la latencia), objetivo (LUFS o null), picoReal, onProgress(0..1, texto) }
     → { chans, master, encendido, integrado, lra, truePeak… } */
  async function mezclar(o) {
    const fs = o.fs, params = o.params, p = D.prepararParams(params), lat = new D.VoxEngine(fs).latency, len = o.n + lat;
    const K = Math.min(nucleos(), Math.max(1, Math.floor(len / fs / 10))); // trozos de menos de 10 s no compensan el margen
    const g = new Grupo(K); actual = g;
    const avisar = (f, txt) => { if (o.onProgress) o.onProgress(f, txt); };
    const ancho = (x) => { if (!x) return null; const y = new Float32Array(len); y.set(x.length > len ? x.subarray(0, len) : x); return y; };
    try {
      // 1) la voz
      const voz = ancho(o.voz) || new Float32Array(len), paso = D.pasoTrozo(fs), margen = Math.ceil(D.MARGEN_VOZ * fs / paso) * paso;
      const cortes = [0]; for (let i = 1; i < K; i++) { const c = Math.round(len * i / K / paso) * paso; if (c > cortes[cortes.length - 1] && c < len) cortes.push(c); } cortes.push(len);
      const N = cortes.length - 1, av = new Array(N).fill(0), v = new Float32Array(len);
      avisar(0, 'Procesando tu voz…');
      await Promise.all(Array.from({ length: N }, async (_, i) => {
        const a = cortes[i], b = cortes[i + 1], pr = Math.min(a, margen), x = voz.slice(a - pr, b);
        const r = await g.pedir(i, { tipo: 'voz', x, previas: pr, fs, params }, [x.buffer], (f) => { av[i] = f; avisar(0.45 * av.reduce((s, q) => s + q, 0) / N, 'Procesando tu voz…'); });
        v.set(r, a); av[i] = 1;
      }));
      // 2) el resto de la mezcla
      const bufs = { bl: ancho(o.bl), br: ancho(o.br), cl: ancho(o.cl), cr: ancho(o.cr) };
      avisar(0.45, 'Mezclando…');
      let [L, R] = await g.pedir(0, Object.assign({ tipo: 'mezcla', v, fs, params }, bufs), [v, bufs.bl, bufs.br, bufs.cl, bufs.cr].filter(Boolean).map((x) => x.buffer), (f) => avisar(0.45 + 0.35 * f, 'Mezclando…'));
      // 3) picos del limitador
      avisar(0.8, 'Ajustando el volumen final…');
      const picos = new Float32Array(len), M = K; let hechos = 0;
      await Promise.all(Array.from({ length: M }, async (_, i) => {
        const a = Math.round(len * i / M), b = Math.round(len * (i + 1) / M), pr = Math.min(a, 256), l = L.slice(a - pr, b), r = R.slice(a - pr, b);
        picos.set(await g.pedir(i, { tipo: 'picos', L: l, R: r, previas: pr, fs }, [l.buffer, r.buffer]), a); avisar(0.8 + 0.08 * ++hechos / M);
      }));
      // 4) limitador y volumen final
      const res = await g.pedir(0, { tipo: 'master', L, R, picos, fs, master: p.master, objetivo: o.objetivo === undefined ? null : o.objetivo, lat }, [L.buffer, R.buffer, picos.buffer], (f) => avisar(0.88 + 0.08 * f));
      L = R = null;
      if (o.picoReal) {
        avisar(0.96, 'Midiendo…'); const nn = res.chans[0].length; let tp = -200;
        // cada trozo lleva 64 muestras de más por cada lado: ningún pico cae fuera
        const ps = await Promise.all(Array.from({ length: M }, (_, i) => { const a = Math.max(0, Math.round(nn * i / M) - 64), b = Math.min(nn, Math.round(nn * (i + 1) / M) + 64), ch = res.chans.map((x) => x.slice(a, b)); return g.pedir(i, { tipo: 'picoReal', chans: ch }, ch.map((x) => x.buffer)); }));
        for (const x of ps) tp = Math.max(tp, x); res.truePeak = tp;
      }
      avisar(1);
      return res;
    } finally { g.cerrar(); if (actual === g) actual = null; }
  }

  window.RenderVox = { mezclar, cancelar, nucleos, cancelado };
})();
