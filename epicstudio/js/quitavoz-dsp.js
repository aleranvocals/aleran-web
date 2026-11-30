'use strict';
/* EpicStudio Lite · Áleran Vocals
 * Quitar la voz: la parte de audio de Demucs (htdemucs_6s), sin IA. Vale para el Worker y para Node.
 * Sigue los pasos de Demucs 4.1 (htdemucs.py, spec.py y apply.py, MIT): 44,1 kHz, trozos de 7,8 s con un 25 % de solape,
 * STFT de 4096 con salto 1024. El modelo recibe la onda [1, 2, 343980] y el espectro [1, 2, 2048, 336, 2], y devuelve
 * por fuente un espectro [1, 6, 4, 2048, 336] (izq. real, izq. imag., der. real, der. imag.) y una onda [1, 6, 2, 343980]. */
(function (root) {
  const SR = 44100, N = 4096, HOP = 1024, T = 336, BINS = N / 2, TROZO = 343980, PASO = 257985, MARGEN = 1536;
  const FUENTES = ['bateria', 'bajo', 'otros', 'voz', 'guitarra', 'piano'], VOZ = 3, ESCALA = Math.sqrt(N);

  // FFT compleja de 4096 en el sitio (radix 2)
  const REV = new Uint16Array(N), COS = new Float64Array(N / 2), SIN = new Float64Array(N / 2), VENT = new Float64Array(N);
  for (let i = 0, bits = Math.log2(N); i < N; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); REV[i] = r; VENT[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); }
  for (let i = 0; i < N / 2; i++) { COS[i] = Math.cos(2 * Math.PI * i / N); SIN[i] = Math.sin(2 * Math.PI * i / N); }
  function fft(re, im, inversa) {
    for (let i = 0; i < N; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    const sg = inversa ? 1 : -1;
    for (let len = 2; len <= N; len <<= 1) {
      const half = len >> 1, st = N / len;
      for (let i = 0; i < N; i += len) for (let k = 0; k < half; k++) {
        const wr = COS[k * st], wi = sg * SIN[k * st], a = i + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
    if (inversa) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
  }
  const reflejo = (i, n) => { if (n < 2) return 0; const p = 2 * (n - 1); i = ((i % p) + p) % p; return i < n ? i : p - i; };

  /** espectro de un trozo estéreo (los dos canales en una sola FFT), sin la última banda, como Demucs */
  function espectro(L, R, out) {
    out = out || new Float32Array(2 * BINS * T * 2);
    const re = new Float64Array(N), im = new Float64Array(N), der = BINS * T * 2, k = 0.5 / ESCALA;
    for (let t = 0; t < T; t++) {
      const ini = t * HOP - MARGEN;
      for (let i = 0; i < N; i++) { const j = reflejo(ini + i, TROZO); re[i] = L[j] * VENT[i]; im[i] = R[j] * VENT[i]; }
      fft(re, im, false);
      for (let f = 0; f < BINS; f++) {
        const g = (N - f) % N, a = (f * T + t) * 2, b = der + a;
        out[a] = k * (re[f] + re[g]); out[a + 1] = k * (im[f] - im[g]);
        out[b] = k * (im[f] + im[g]); out[b + 1] = k * (re[g] - re[f]);
      }
    }
    return out;
  }
  /** onda estéreo de la suma de unas fuentes: su espectro (se suma antes de la FFT inversa) más su parte de onda */
  function onda(freq, time, fuentes) {
    const oL = new Float64Array(T * HOP + N), oR = new Float64Array(T * HOP + N), re = new Float64Array(N), im = new Float64Array(N), P = BINS * T;
    for (let t = 0; t < T; t++) {
      re.fill(0); im.fill(0);
      for (let f = 0; f < BINS; f++) {
        let lr = 0, li = 0, rr = 0, ri = 0; const q = f * T + t;
        for (const s of fuentes) { const o = s * 4 * P + q; lr += freq[o]; li += freq[o + P]; rr += freq[o + 2 * P]; ri += freq[o + 3 * P]; }
        if (f === 0) { re[0] = lr; im[0] = rr; } else { re[f] = lr - ri; im[f] = li + rr; re[N - f] = lr + ri; im[N - f] = rr - li; }
      }
      fft(re, im, true);
      for (let i = 0, o = t * HOP; i < N; i++, o++) { oL[o] += re[i] * VENT[i]; oR[o] += im[i] * VENT[i]; }
    }
    // Hann al cuadrado con un 75 % de solape suma siempre 1,5 (Demucs también cuenta los cuadros vacíos de los bordes)
    const L = new Float32Array(TROZO), R = new Float32Array(TROZO), k = ESCALA / 1.5;
    for (let i = 0; i < TROZO; i++) {
      let l = oL[i + MARGEN] * k, r = oR[i + MARGEN] * k;
      for (const s of fuentes) { const o = s * 2 * TROZO + i; l += time[o]; r += time[o + TROZO]; }
      L[i] = l; R[i] = r;
    }
    return [L, R];
  }

  /** cambio de frecuencia de muestreo sin retraso (sinc con ventana de Kaiser y fases exactas) */
  function remuestrear(x, de, a) {
    if (de === a) return x;
    const mcd = (p, q) => (q ? mcd(q, p % q) : p), g = mcd(de, a), sube = a / g, baja = de / g;
    const corte = Math.min(1, a / de) * 0.97, medio = Math.ceil(64 / Math.min(1, a / de)), taps = 2 * medio, beta = 9;
    const i0 = (v) => { let s = 1, t = 1; for (let k = 1; k < 40; k++) { t *= (v / (2 * k)) * (v / (2 * k)); s += t; } return s; }, ib = i0(beta);
    const tabla = new Float32Array(sube * taps);
    for (let p = 0; p < sube; p++) {
      let suma = 0;
      for (let k = 0; k < taps; k++) {
        const d = k - medio + 1 - p / sube, u = d / medio, z = Math.PI * corte * d;
        const v = Math.abs(u) >= 1 ? 0 : (Math.abs(z) < 1e-9 ? 1 : Math.sin(z) / z) * i0(beta * Math.sqrt(1 - u * u)) / ib;
        tabla[p * taps + k] = v; suma += v;
      }
      for (let k = 0; k < taps; k++) tabla[p * taps + k] /= suma;
    }
    const n = Math.round(x.length * a / de), y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const pos = i * baja, e = Math.floor(pos / sube), o = (pos % sube) * taps, j0 = e - medio + 1;
      let s = 0;
      for (let k = Math.max(0, -j0), fin = Math.min(taps, x.length - j0); k < fin; k++) s += x[j0 + k] * tabla[o + k];
      y[i] = s;
    }
    return y;
  }

  const PESO = (() => { const w = new Float32Array(TROZO), m = TROZO / 2; for (let i = 0; i < TROZO; i++) w[i] = Math.min(i + 1, TROZO - i) / m; return w; })();
  const MUSICA = [0, 1, 2, 4, 5];

  /** Separa la voz. `modelo(onda, espectro)` devuelve (o promete) { freq, time } de un trozo.
   *  La pista es la suma de las otras cinco fuentes (como «no_vocals» de Demucs): es la versión que eligió Áleran.
   *  Devuelve { pista: [L, R], voz } a la frecuencia original. La voz solo se calcula con op.conVoz (la app no la usa y gasta
   *  memoria y tiempo); si no, es null. op.fase('audio' | 'terminando') avisa de los pasos largos. Cada trozo se comprueba:
   *  si el modelo da valores no válidos o todo ceros con sonido, lanza un error en ese momento. */
  async function separar(canales, sr, modelo, avance, op) {
    op = op || {}; const fase = op.fase || (() => {});
    let oL = canales[0], oR = canales[1] || canales[0]; const mono = oR === oL, largo = oL.length, Q = op.conVoz ? 4 : 2;
    fase('audio');
    let L = remuestrear(oL, sr, SR), R = mono ? L : remuestrear(oR, sr, SR); const n = L.length;
    oL = oR = null; canales.length = 0; // la copia original ya no hace falta
    // Demucs iguala el volumen de toda la canción (media y desviación de la suma mono)
    let media = 0, des = 0;
    for (let i = 0; i < n; i++) media += 0.5 * (L[i] + R[i]); media /= Math.max(1, n);
    for (let i = 0; i < n; i++) des += (0.5 * (L[i] + R[i]) - media) ** 2; des = Math.sqrt(des / Math.max(1, n - 1));
    const esc = des + 1e-8, sal = []; for (let q = 0; q < Q; q++) sal.push(new Float32Array(n));
    let peso = new Float32Array(n);
    const mez = new Float32Array(2 * TROZO), cL = mez.subarray(0, TROZO), cR = mez.subarray(TROZO), X = new Float32Array(2 * BINS * T * 2);
    const total = Math.max(1, Math.ceil(n / PASO));
    for (let k = 0; k < total; k++) {
      const ini = k * PASO, c = Math.min(TROZO, n - ini), antes = Math.floor((TROZO - c) / 2);
      // el último trozo se completa con el audio de alrededor y, si no hay, con ceros
      let pico = 0;
      for (let i = 0, j = ini - antes; i < TROZO; i++, j++) {
        if (j < 0 || j >= n) { cL[i] = cR[i] = 0; continue; }
        cL[i] = (L[j] - media) / esc; cR[i] = (R[j] - media) / esc;
        const p = Math.max(Math.abs(L[j]), Math.abs(R[j])); if (p > pico) pico = p;
      }
      let s = null;
      if (pico > 1e-5) {
        espectro(cL, cR, X);
        const r = await modelo(mez, X); let algo = false;
        for (let i = 0; i < r.time.length && !algo; i++) algo = r.time[i] !== 0;
        for (let i = 0; i < r.freq.length && !algo; i++) algo = r.freq[i] !== 0;
        if (!algo) throw new Error('El cálculo ha salido vacío.');
        s = onda(r.freq, r.time, MUSICA); if (Q === 4) s.push(...onda(r.freq, r.time, [VOZ]));
        for (const x of s) for (let i = 0; i < x.length; i++) if (!isFinite(x[i])) throw new Error('El cálculo ha dado datos no válidos.');
        if (mono) for (let q = 0; q < Q; q += 2) for (let i = 0, a = s[q], b = s[q + 1]; i < TROZO; i++) a[i] = b[i] = 0.5 * (a[i] + b[i]);
      }
      for (let i = 0; i < c; i++) {
        const w = PESO[i], j = ini + i; peso[j] += w;
        if (s) for (let q = 0; q < Q; q++) sal[q][j] += s[q][antes + i] * w;
      }
      if (avance) avance(k + 1, total);
    }
    fase('terminando');
    L = R = null;
    // el desplazamiento quitado al principio vuelve una sola vez, en la pista
    for (let q = 0; q < Q; q++) for (let i = 0, y = sal[q]; i < n; i++) y[i] = y[i] / (peso[i] || 1) * esc + (q < 2 ? media : 0);
    peso = null;
    // canal a canal, soltando cada uno al terminar; en mono, el segundo es una copia del primero
    const r = [];
    for (let q = 0; q < Q; q++) {
      if (mono && q % 2) { r.push(r[q - 1].slice()); sal[q] = null; continue; }
      let u = remuestrear(sal[q], SR, sr); sal[q] = null;
      if (u.length !== largo) { const z = new Float32Array(largo); z.set(u.subarray(0, largo)); u = z; }
      r.push(u);
    }
    return { pista: [r[0], r[1]], voz: Q === 4 ? [r[2], r[3]] : null };
  }

  const api = { SR, N, HOP, T, BINS, TROZO, PASO, MARGEN, FUENTES, VOZ, espectro, onda, remuestrear, separar };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.QuitaVozDSP = api;
})(typeof self !== 'undefined' ? self : globalThis);
