// Firefox no deja conectar un micro con otra frecuencia de muestreo que la del audio: aviso claro.
function micSource(ctx, stream) {
  try { return ctx.createMediaStreamSource(stream); } catch (e) {
    if (e && e.name === 'NotSupportedError') throw new Error('Tu micrófono y tu salida de audio funcionan a frecuencias distintas y este navegador no puede juntarlos. Ponlos los dos a 48 000 Hz en la configuración de sonido del ordenador, o usa Chrome o Edge.');
    throw e;
  }
}
/* EpicStudio Lite · motor de audio del navegador: reproducción, grabación con compensación de
 * latencia, calibración, render sin conexión (exportar) y medidores. */
(function () {
  'use strict';
  const D = window.VoxDSP;

  // El mismo código DSP se carga en el AudioWorklet como Blob (funciona también abriendo el archivo
  // local, sin servidor, y en cualquier ruta de la web).
  let workletURL = null;
  function getWorkletURL() {
    if (!workletURL) {
      const src = '(' + window.voxdspModule.toString() + ')();';
      workletURL = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
    }
    return workletURL;
  }

  // Compresor de la escucha directa: sin mirar por adelantado, así que no añade ni una muestra de retraso (el DynamicsCompressor del navegador suma unos 6 ms)
  let compURL = null;
  function getCompURL() {
    if (!compURL) compURL = URL.createObjectURL(new Blob([`registerProcessor('vox-comp-directo', class extends AudioWorkletProcessor {
      static get parameterDescriptors() { return [{ name: 'cantidad', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }, { name: 'ruido', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }]; }
      constructor() { super(); this.env = 0; this.gr = 0; this.q = 0; this.ex = 0; this.r = 0; }
      process(ins, outs, p) {
        const x = ins[0][0], y = outs[0][0]; if (!x) { y.fill(0); return true; }
        const at = Math.exp(-1 / (0.004 * sampleRate)), re = Math.exp(-1 / (0.12 * sampleRate)), ob = p.cantidad[0], oru = p.ruido[0];
        for (let i = 0; i < x.length; i++) {
          this.q += (ob - this.q) * 0.001; const q = this.q, a = Math.abs(x[i]) || 0;
          this.env = a > this.env ? a : Math.max(a, this.env * re);
          const n = 20 * Math.log10(this.env + 1e-6) - (-14 - 14 * q), pend = 1 - 1 / (1 + 3 * q); // umbral de -14 a -28 dB, ratio de 1:1 a 4:1, codo de 6 dB
          const g = n <= -3 ? 0 : n < 3 ? pend * (n + 3) * (n + 3) / 12 : pend * n;
          this.gr = g > this.gr ? g + (this.gr - g) * at : g + (this.gr - g) * re;
          this.r += (oru - this.r) * 0.001; // quitar ruido: baja con suavidad lo muy flojo (hasta 18 dB) y abre en 4 ms
          const e = Math.min(18 * this.r, Math.max(0, -65 + 25 * this.r - 20 * Math.log10(this.env + 1e-6)) * this.r * 2);
          this.ex = e < this.ex ? e + (this.ex - e) * at : e + (this.ex - e) * re;
          y[i] = x[i] * Math.pow(10, (6 * q - this.gr - this.ex) / 20) || 0;
        }
        return true;
      }
    });
    // limitador final, también sin mirar por adelantado: se puede subir mucho el volumen sin pasar de 0,7
    registerProcessor('vox-lim-directo', class extends AudioWorkletProcessor {
      constructor() { super(); this.g = 1; }
      process(ins, outs) {
        const x = ins[0], y = outs[0], re = 1 - Math.exp(-1 / (0.09 * sampleRate)); if (!x.length) { for (const c of y) c.fill(0); return true; }
        for (let i = 0; i < y[0].length; i++) {
          let pk = 0; for (const c of x) { const a = Math.abs(c[i]); if (a > pk) pk = a; }
          const t = pk > 0.7 ? 0.7 / pk : 1; this.g = t < this.g ? t : this.g + (t - this.g) * re;
          for (let c = 0; c < y.length; c++) y[c][i] = x[Math.min(c, x.length - 1)][i] * this.g || 0;
        }
        return true;
      }
    });`], { type: 'application/javascript' }));
    return compURL;
  }

  // Afinador (25/11): el análisis y el desplazamiento de la toma van en un Worker (la página no se congela).
  let afWorker = null, afId = 0; const afPend = new Map();
  function afinadorWorker() {
    if (!afWorker) {
      const src = 'const D = (' + window.voxdspModule.toString() + ')();\n' +
        'onmessage = (e) => { const m = e.data; try {\n' +
        '  if (m.tipo === "ref") { postMessage({ id: m.id, ref: D.referenciaAfinacion(m.chans, m.fs, 90) }); return; }\n' +
        '  const an = m.an || D.analizarAfinacion(m.x, m.fs);\n' +
        '  const y = D.afinarVoz(m.x, m.fs, an, m.o);\n' +
        '  postMessage({ id: m.id, an, y, plan: D.planAfinacion(an, m.o) }, [y.buffer]);\n' +
        '} catch (err) { postMessage({ id: m.id, error: String(err && err.message || err) }); } };';
      afWorker = new Worker(URL.createObjectURL(new Blob([src], { type: 'application/javascript' })));
      afWorker.onmessage = (e) => { const p = afPend.get(e.data.id); if (!p) return; afPend.delete(e.data.id); if (e.data.error) p.rej(new Error(e.data.error)); else p.res(e.data); };
      afWorker.onerror = (e) => { afFallo(new Error(e.message || 'Error del afinador')); };
    }
    return afWorker;
  }
  // el Worker murió o no contesta: se rechaza todo lo pendiente y se crea otro la próxima vez
  function afFallo(err) { const w = afWorker; afWorker = null; try { if (w) w.terminate(); } catch (e) { /* ya cerrado */ } for (const p of afPend.values()) { clearTimeout(p.to); p.rej(err); } afPend.clear(); }
  // límite: 30 s + 2 × la duración de la toma (afinar 5 min tarda unos pocos segundos)
  function afPedir(m, transfer, segs) {
    return new Promise((res, rej) => {
      let w; try { w = afinadorWorker(); } catch (e) { rej(new Error('Este navegador no deja afinar (' + (e.message || e) + ')')); return; }
      const id = ++afId, to = setTimeout(() => afFallo(new Error('El afinador tardó demasiado')), (30 + 2 * (segs || 0)) * 1000);
      afPend.set(id, { res: (d) => { clearTimeout(to); res(d); }, rej: (e) => { clearTimeout(to); rej(e); }, to });
      w.postMessage(Object.assign({ id }, m), transfer || []);
    });
  }

  const LS_LAT = 'voxlite.latencia';
  const leerLat = () => { try { return JSON.parse(localStorage.getItem(LS_LAT) || '{}'); } catch (e) { return {}; } };
  const num = (v, a, b, d) => (typeof v === 'number' && isFinite(v) ? Math.min(b, Math.max(a, v)) : d);
  const guardarLat = (o) => { try { localStorage.setItem(LS_LAT, JSON.stringify(o)); } catch (e) { /* sin almacenamiento */ } };

  class Motor {
    constructor() {
      this.ctx = null; this.node = null; this.ready = null;
      this.base = null; this.baseNombre = '';
      this.toma = null; // { buffer, inicio }
      this.coros = []; // [{ buffer, inicio, vol (dB), pan (−100…100) }]: tomas que suenan como coro (24/11)
      this.srcC = [];
      this.params = D.defaultParams();
      this.playing = false; this.pos = 0; this.t0 = 0; this.p0 = 0;
      this.srcV = null; this.srcB = null;
      this.loop = null; // {a, b}
      this.onMeters = null; this.onEnd = null; this.onRecLevel = null; this.onRecChunk = null;
      this.rec = null;
      this.latInfo = { auto: 0, calibrada: null, ajuste: 0 };
      const l = leerLat(); if (typeof l.calibrada === 'number') this.latInfo.calibrada = l.calibrada; if (typeof l.ajuste === 'number') this.latInfo.ajuste = l.ajuste; if (typeof l.calSalida === 'number') this.latInfo.calSalida = l.calSalida;
      this.inputDevice = l.inputDevice || '';
      this.mon = null; this._monT = 0; this.monAj = { vol: num(l.monVol2, -30, 30, 6), brillo: num(l.monBrillo, 0, 100, 30), cuerpo: num(l.monCuerpo, 0, 100, 15), ruido: num(l.monRuido, 0, 100, 0), reverb: num(l.monReverb, 0, 100, 25), comp: num(l.monComp, 0, 100, 35), estable: l.monEstable === true, salida: num(l.monSalida, 0, 2, 0) }; this.onMon = null;
      this.proc = Object.assign({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }, l.proc || {});
    }

    async init() {
      if (this.ready) return this.ready;
      this.ready = (async () => {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) throw new Error('Este navegador no tiene Web Audio. Usa Chrome, Edge o Safari actualizados.');
        this.ctx = new AC({ latencyHint: 'interactive' });
        if (!this.ctx.audioWorklet) throw new Error('Este navegador no tiene AudioWorklet. Actualiza Chrome, Edge o Safari (14.1 o más nuevo).');
        await this.ctx.audioWorklet.addModule(getWorkletURL());
        this.node = new AudioWorkletNode(this.ctx, 'vox-processor', { numberOfInputs: 3, numberOfOutputs: 2, outputChannelCount: [2, 1], processorOptions: { params: this.params } });
        this.node.connect(this.ctx.destination, 0);
        this.anVoz = this.ctx.createAnalyser(); this.anVoz.fftSize = 8192; this.anVoz.smoothingTimeConstant = 0.75;
        this.node.connect(this.anVoz, 1);
        this.latencia = new D.VoxEngine(this.ctx.sampleRate).latency; // muestras de la cadena
        this.node.port.onmessage = (e) => {
          const d = e.data;
          if (d.type === 'meters' && this.onMeters) this.onMeters(d.m);
          if (d.type === 'lufs' && this._lufsRes) { this._lufsRes(d); this._lufsRes = null; }
        };
        this.ctx.onstatechange = () => { if (this.onState) this.onState(this.ctx.state); };
      })();
      this.ready.catch(() => { const c = this.ctx; this.ready = this.ctx = this.node = null; if (c) c.close().catch(() => {}); }); // para poder reintentarlo
      return this.ready;
    }
    async resume() { await this.init(); if (this.ctx.state !== 'running') await this.ctx.resume(); }
    get sr() { return this.ctx ? this.ctx.sampleRate : 48000; }

    setParams(p) { this.params = p; if (this.node) this.node.port.postMessage({ type: 'params', params: p }); }
    resetLufs() { if (this.node) this.node.port.postMessage({ type: 'lufs-reset' }); }

    // ── archivos ──
    async decode(arrayBuffer) {
      await this.init();
      return await new Promise((res, rej) => {
        const p = this.ctx.decodeAudioData(arrayBuffer, res, (e) => rej(e || new Error('No se pudo leer el audio')));
        if (p && p.then) p.then(res, rej);
      });
    }
    toMono(buf) {
      if (buf.numberOfChannels === 1) return buf;
      const n = buf.length, out = this.ctx.createBuffer(1, n, buf.sampleRate), o = out.getChannelData(0);
      for (let c = 0; c < buf.numberOfChannels; c++) { const x = buf.getChannelData(c); for (let i = 0; i < n; i++) o[i] += x[i] / buf.numberOfChannels; }
      return out;
    }
    // la toma principal tal como entra en la cadena: afinada si el Afinador está encendido y ya calculada (no con Bypass)
    vozBuf(t, p) { p = p || this.params; return t.afinado && p && p.afinador && p.afinador.on && !p.bypass ? t.afinado : t.buffer; }
    // Afinador: referencia de la base y toma afinada (copias: los buffers de audio no se tocan)
    async refBase(buf) { const chans = []; for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c).slice(0, Math.min(buf.length, Math.round(90 * buf.sampleRate)))); return (await afPedir({ tipo: 'ref', chans, fs: buf.sampleRate }, chans.map((c) => c.buffer))).ref; }
    async afinar(buf, an, o) {
      const x = buf.getChannelData(0).slice(); const r = await afPedir({ x, fs: buf.sampleRate, an, o }, [x.buffer], buf.duration);
      await this.init(); const out = this.ctx.createBuffer(1, r.y.length, buf.sampleRate); out.copyToChannel(r.y, 0);
      return { buffer: out, an: r.an, plan: r.plan };
    }
    duracion() {
      let d = this.base ? this.base.duration : 0;
      if (this.toma) d = Math.max(d, this.toma.inicio + this.toma.buffer.duration);
      for (const c of this.coros) d = Math.max(d, c.inicio + c.buffer.duration);
      return d;
    }

    // ── reproducción ──
    position() { return this.playing ? this.p0 + (this.ctx.currentTime - this.t0) : this.pos; }
    _sources(pos, when) {
      const ctx = this.ctx;
      if (this.base) {
        const s = ctx.createBufferSource(); s.buffer = this.base; s.connect(this.node, 0, 1);
        if (pos < this.base.duration) s.start(when, pos);
        this.srcB = s;
      }
      if (this.toma) {
        const t = this.toma, s = ctx.createBufferSource(); s.buffer = this.vozBuf(t); s.connect(this.node, 0, 0);
        if (pos < t.inicio) s.start(when + (t.inicio - pos), 0);
        else if (pos - t.inicio < t.buffer.duration) s.start(when, pos - t.inicio);
        this.srcV = s;
      }
      this.srcC = this.coros.map((c) => this._coroSrc(ctx, this.node, c, pos, when));
    }
    // una toma de coro: fuente → volumen → panorama → entrada 3 del motor (el bus de coros)
    _coroSrc(ctx, node, c, pos, when, p) {
      const s = ctx.createBufferSource(); s.buffer = this.vozBuf(c, p); // afinado si el Afinador está encendido
      const g = ctx.createGain(); g.gain.value = D.dbToLin(c.vol || 0);
      const pn = ctx.createStereoPanner ? ctx.createStereoPanner() : null; if (pn) pn.pan.value = D.clamp((c.pan || 0) / 100, -1, 1);
      s.connect(g); if (pn) { g.connect(pn); pn.connect(node, 0, 2); } else g.connect(node, 0, 2);
      if (pos < c.inicio) s.start(when + (c.inicio - pos), 0); else if (pos - c.inicio < c.buffer.duration) s.start(when, pos - c.inicio);
      return { s, g, pn };
    }
    // volumen y panorama de los coros mientras suena (sin cortar)
    mezclaCoros() { if (this.rec) return; this.coros.forEach((c, i) => { const r = this.srcC[i]; if (!r) return; r.g.gain.setTargetAtTime(D.dbToLin(c.vol || 0), this.ctx.currentTime, 0.02); if (r.pn) r.pn.pan.setTargetAtTime(D.clamp((c.pan || 0) / 100, -1, 1), this.ctx.currentTime, 0.02); }); }
    _stopSources() {
      for (const s of [this.srcB, this.srcV, ...this.srcC.map((r) => r.s)]) if (s) { try { s.stop(); } catch (e) { /* ya parado */ } s.disconnect(); }
      for (const r of this.srcC) { r.g.disconnect(); if (r.pn) r.pn.disconnect(); }
      this.srcB = this.srcV = null; this.srcC = [];
    }
    async play(from) {
      await this.resume();
      if (this.node) this.node.port.postMessage({ type: 'rider-reset' }); // el rider aprende desde aquí, igual que al exportar
      clearTimeout(this._raf);
      if (this.playing) this._stopSources();
      const pos = Math.max(0, from !== undefined ? from : this.pos); // nunca antes del principio: justo al arrancar, la posición aún es un poco negativa
      const when = this.ctx.currentTime + 0.05;
      this._sources(pos, when);
      this._callarMetro(true);
      this.playing = true; this.t0 = when; this.p0 = pos;
      this._tick();
    }
    _tick() {
      if (!this.playing) return;
      const p = this.position(), dur = this.duracion();
      if (this.loop && !this.rec && p >= this.loop.b) { this.play(this.loop.a); return; } // al grabar no se repite: la toma iría desfasada
      if (p > dur + 2.5 && !this.rec) { this.stop(); this.pos = 0; if (this.onEnd) this.onEnd(); return; }
      this._metro();
      this._raf = setTimeout(() => this._tick(), 25);
    }
    stop() { if (this.playing) this.pos = Math.max(0, this.position()); // parar en plena cuenta atrás
      this.playing = false; this._stopSources(); clearTimeout(this._raf); this._callarMetro(true); }
    seek(t) { t = Math.max(0, t); if (this.playing) this.play(t); else this.pos = t; }

    // ── latencia ──
    latenciaTotal() {
      // ida (lo que oyes) + vuelta (lo que entra por el micro). Si se calibró, manda la medida.
      const L = this.latInfo;
      return (L.calibrada !== null ? L.calibrada : L.auto) + L.ajuste / 1000;
    }
    _estimar(track) {
      const ctx = this.ctx; let out = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
      if (!out) out = 0.02;
      let inp = 0; try { inp = (track.getSettings && track.getSettings().latency) || 0; } catch (e) { inp = 0; }
      if (!inp) inp = 0.01;
      this.latInfo.auto = out + inp; this.latInfo.entrada = inp;
    }
    guardarAjustes() { guardarLat({ calibrada: this.latInfo.calibrada, calSalida: this.latInfo.calSalida, ajuste: this.latInfo.ajuste, inputDevice: this.inputDevice, proc: this.proc, monVol2: this.monAj.vol, monBrillo: this.monAj.brillo, monCuerpo: this.monAj.cuerpo, monRuido: this.monAj.ruido, monReverb: this.monAj.reverb, monComp: this.monAj.comp, monEstable: this.monAj.estable, monSalida: this.monAj.salida }); }
    _claveMicro() { return JSON.stringify([this.inputDevice, this.proc]); }

    async listarEntradas() {
      try { const d = await navigator.mediaDevices.enumerateDevices(); return d.filter((x) => x.kind === 'audioinput'); } catch (e) { return []; }
    }
    async abrirMicro() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('El navegador no deja usar el micrófono aquí. La página debe abrirse con https:// (o desde tu ordenador).');
      await this.resume();
      // si la escucha directa ya tiene este micro abierto, se comparte (en el iPhone, abrirlo dos veces corta el primero)
      if (this.mon && this.mon.clave === this._claveMicro() && this.mon.stream.getAudioTracks()[0].readyState === 'live') { const st = this.mon.stream.clone(); this._estimar(st.getAudioTracks()[0]); return st; } // la latencia se estima siempre de nuevo
      const c = { echoCancellation: this.proc.echoCancellation, noiseSuppression: this.proc.noiseSuppression, autoGainControl: this.proc.autoGainControl, latency: 0 };
      if (this.inputDevice) c.deviceId = { exact: this.inputDevice };
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: c }); }
      catch (e) {
        if (e && e.name === 'OverconstrainedError') { delete c.deviceId; stream = await navigator.mediaDevices.getUserMedia({ audio: c }); }
        else throw e;
      }
      const track = stream.getAudioTracks()[0];
      this._estimar(track);
      return stream;
    }

    // Vigila el nivel del micro sin grabar (para la ventana de grabación).
    async monitorizarNivel(stream, onLevel) {
      const src = micSource(this.ctx, stream);
      const an = this.ctx.createAnalyser(); an.fftSize = 2048; src.connect(an);
      const buf = new Float32Array(an.fftSize); let on = true;
      const loop = () => { if (!on) return; an.getFloatTimeDomainData(buf); let m = 0; for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > m) m = a; } onLevel(m); requestAnimationFrame(loop); };
      loop();
      return () => { on = false; src.disconnect(); };
    }

    // ── escucha directa: micro → salida por el camino más corto (no pasa por la cadena de efectos ni cambia lo que se graba) ──
    // Usa su propio AudioContext con el búfer más pequeño que dé el equipo. El principal no cambia: ni la reproducción ni la compensación de las tomas.
    async encenderMonitor(stream) {
      this.apagarMonitor(); const turno = ++this._monT;
      // se crea ya, dentro del toque del usuario (después de una espera, el navegador podría no dejarlo sonar)
      let propio = null; if (!this.monAj.estable) try { propio = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 0 }); propio.resume().catch(() => {}); } catch (e) { propio = null; }
      const cerrar = () => { if (propio) propio.close().catch(() => {}); propio = null; };
      let st = null;
      const fuera = () => { if (st) st.getTracks().forEach((t) => t.stop()); cerrar(); };
      const clave = this._claveMicro(); let src = null;
      try {
        await this.resume(); st = stream ? stream.clone() : await this.abrirMicro();
        for (let i = 0; i < 20 && propio && propio.state !== 'running'; i++) await new Promise((r) => setTimeout(r, 50));
        if (turno !== this._monT) { fuera(); return false; } // lo apagaron mientras se abría
        if (propio && propio.state !== 'running') cerrar();
        if (propio) try { src = micSource(propio, st); } catch (e) { cerrar(); } // si el equipo no deja, se usa el motor principal
        if (!src) src = micSource(this.ctx, st);
      } catch (e) { fuera(); throw e; }
      const ctx = propio || this.ctx, sr = ctx.sampleRate;
      let comp = null, lim = null; // si el navegador no puede, se oye igual pero sin compresión
      try { await Promise.race([ctx.audioWorklet.addModule(getCompURL()), new Promise((_, rej) => setTimeout(() => rej(new Error('tarda demasiado')), 2000))]); comp = new AudioWorkletNode(ctx, 'vox-comp-directo', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' }); lim = new AudioWorkletNode(ctx, 'vox-lim-directo', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' }); }
      catch (e) { console.warn('Escucha sin compresión:', e); }
      if (turno !== this._monT) { src.disconnect(); fuera(); return false; }
      const G = (v) => { const g = ctx.createGain(); g.gain.value = v; return g; };
      const mono = G(1); mono.channelCount = 1; mono.channelCountMode = 'explicit';
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 70;
      const conv = ctx.createConvolver(), ir = ctx.createBuffer(2, Math.round(sr * 1.3), sr);
      for (let c = 0; c < 2; c++) { const d = ir.getChannelData(c); let lp = 0; for (let i = 0; i < d.length; i++) { const t = i / sr; lp += 0.45 * ((Math.random() * 2 - 1) - lp); d[i] = t < 0.012 ? 0 : lp * Math.exp(-t * 4.6); } }
      conv.buffer = ir;
      const rev = G(0), vol = G(0), fade = G(0), sh = ctx.createWaveShaper(), cv = new Float32Array(2049);
      for (let i = 0; i < cv.length; i++) { const x = i / 1024 - 1, a = Math.abs(x); cv[i] = Math.sign(x) * (a < 0.5 ? a : 0.5 + 0.3 * Math.tanh((a - 0.5) / 0.3)); } // techo suave sin retraso: protege el oído
      sh.curve = cv;
      const an = ctx.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0;
      const sal = ctx.createAnalyser(); sal.fftSize = 4096; sal.smoothingTimeConstant = 0; sh.connect(sal);
      const ton = ctx.createAnalyser(); ton.fftSize = 4096; ton.smoothingTimeConstant = 0; hp.connect(ton); // el pitido se busca en el micro, antes de los efectos; el nivel, a la salida
      src.connect(mono); mono.connect(hp); hp.connect(an);
      const eq = (tipo, hz) => { const f = ctx.createBiquadFilter(); f.type = tipo; f.frequency.value = hz; return f; }, cuerpo = eq('lowshelf', 220), brillo = eq('highshelf', 4500);
      hp.connect(cuerpo); cuerpo.connect(brillo); const voz = comp || brillo; if (comp) brillo.connect(comp); voz.connect(vol); voz.connect(conv); conv.connect(rev); rev.connect(vol); if (lim) { vol.connect(lim); lim.connect(sh); } else vol.connect(sh); sh.connect(fade); fade.connect(ctx.destination);
      const m = this.mon = { ctx, propio: !!propio, stream: st, clave, nodos: [src, mono, hp, conv, rev, vol, sh, fade, an, sal, ton, cuerpo, brillo, ...(comp ? [comp] : []), ...(lim ? [lim] : [])], comp, cuerpo, brillo, rev, vol, fade, callado: false };
      st.getAudioTracks()[0].addEventListener('ended', () => { if (this.mon === m) { this.apagarMonitor(); if (this.onMon) this.onMon('micro'); } });
      // acople: lo que SALE es fuerte y casi una sola frecuencia quieta durante 1,4 s (o esa frecuencia recortada: solo armónicos impares).
      // Una voz lleva armónicos pares, así que no lo apaga aunque sea muy fuerte
      const x = new Float32Array(an.fftSize), y = new Float32Array(sal.fftSize), f = new Float32Array(sal.frequencyBinCount); let pita = 0, k0 = -9;
      m.timer = setInterval(() => {
        an.getFloatTimeDomainData(x); let e = 0, pk = 0; for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > pk) pk = a; }
        m.pico = pk; sal.getFloatTimeDomainData(y); for (let i = 0; i < y.length; i++) e += y[i] * y[i];
        if (Math.sqrt(e / y.length) < 0.22 || m.callado) { pita = 0; return; }
        ton.getFloatFrequencyData(f); let tot = 0, k = 0; for (let i = 0; i < f.length; i++) { const p = Math.pow(10, f[i] / 10); tot += p; if (f[i] > f[k]) k = i; }
        const banda = (c) => { let z = 0; for (let i = Math.max(0, c - 3); i <= Math.min(f.length - 1, c + 3); i++) z += Math.pow(10, f[i] / 10); return z; };
        const f1 = banda(k); let imp = f1; for (let n = 3; n <= 25 && k * n < f.length; n += 2) imp += banda(k * n);
        pita = f1 > 0.74 * tot && imp > 0.95 * tot && (pita === 0 || Math.abs(k - k0) <= 1) ? pita + 1 : 0; k0 = k;
        if (pita >= 17 && this.mon === m) { this.apagarMonitor(); if (this.onMon) this.onMon('acople'); }
      }, 80);
      m.revisa = () => { // el sistema puede cortar el audio (una llamada en el iPhone): se reanuda o se avisa; nunca queda encendido sin sonar
        if (this.mon !== m || ctx.state === 'running' || document.hidden) return; ctx.resume().catch(() => {});
        setTimeout(() => { if (this.mon === m && ctx.state !== 'running' && !document.hidden) { this.apagarMonitor(); if (this.onMon) this.onMon('parado'); } }, 1500);
      };
      if (propio) propio.onstatechange = m.revisa;
      this.ajustarMonitor(); fade.gain.setValueAtTime(0, ctx.currentTime); fade.gain.linearRampToValueAtTime(1, ctx.currentTime + 0.15);
      if (this.onMon) this.onMon('on');
      return true;
    }
    ajustarMonitor(o) {
      if (o) Object.assign(this.monAj, o); const m = this.mon; if (!m) return; const t = m.ctx.currentTime;
      m.vol.gain.setTargetAtTime(D.dbToLin(this.monAj.vol), t, 0.02); if (m.comp) { m.comp.parameters.get('cantidad').setValueAtTime(this.monAj.comp / 100, t); m.comp.parameters.get('ruido').setValueAtTime(this.monAj.ruido / 100, t); }
      m.cuerpo.gain.setTargetAtTime(this.monAj.cuerpo * 0.08, t, 0.02); m.brillo.gain.setTargetAtTime(this.monAj.brillo * 0.09, t, 0.02);
      m.rev.gain.setTargetAtTime(Math.pow(this.monAj.reverb / 100, 1.5) * 1.6, t, 0.02);
    }
    // lo calla un momento (calibrar, o grabar oyéndose de otra forma) sin cerrar el micro
    callarMonitor(si) { const m = this.mon; if (!m || m.callado === !!si) return; m.callado = !!si; m.fade.gain.cancelScheduledValues(m.ctx.currentTime); m.fade.gain.setTargetAtTime(si ? 0 : 1, m.ctx.currentTime, 0.015); }
    apagarMonitor() {
      this._monT++; const m = this.mon; if (!m) return; this.mon = null; clearInterval(m.timer);
      m.fade.gain.cancelScheduledValues(m.ctx.currentTime); m.fade.gain.setTargetAtTime(0, m.ctx.currentTime, 0.01);
      setTimeout(() => { for (const n of m.nodos) n.disconnect(); m.stream.getTracks().forEach((t) => t.stop()); if (m.propio) m.ctx.close().catch(() => {}); }, 80);
      if (this.onMon) this.onMon('off');
    }
    // retraso aproximado en segundos (null = aún no se sabe). Con efectos: el motor principal más la cadena. Directa: entrada + su propia salida
    retrasoEscucha(conEfectos) {
      const L = this.latInfo, c = this.ctx, suma = (x) => (x ? (x.outputLatency || 0) + (x.baseLatency || 0) : 0);
      if (conEfectos) return (L.calibrada !== null ? L.calibrada : L.auto || (suma(c) || 0.02) + 0.01) + (this.latencia || 0) / this.sr;
      if (this.mon && this.mon.ctx.state === 'running') { const x = suma(this.mon.ctx); if (x) this.monAj.salida = x; }
      const sal = this.monAj.salida; if (!sal) return null;
      const ent = L.calibrada !== null && typeof L.calSalida === 'number' ? Math.max(0.003, L.calibrada - L.calSalida) : L.entrada || 0.01; // calibrado: se descuenta la salida del motor principal
      return ent + sal;
    }

    // el clic del metrónomo de aleranvocals.es/herramientas (02/12): onda cuadrada aguda, 3000 Hz en el «1» y 2200 en los demás, 45 ms
    _click(when, acento, deMetro) {
      // los clics van directos a la salida (nunca se exportan): se retrasan lo mismo que la cadena para sonar junto a la base
      when += this.latencia / this.ctx.sampleRate;
      const ctx = this.ctx, o = ctx.createOscillator(), g = ctx.createGain(), pico = (acento ? 0.65 : 0.45) * (this.metroVol === undefined ? 0.7 : this.metroVol);
      o.type = 'square'; o.frequency.value = acento ? 3000 : 2200;
      g.gain.setValueAtTime(0.0001, when); g.gain.exponentialRampToValueAtTime(Math.max(0.0001, pico), when + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, when + 0.045);
      o.connect(g); g.connect(ctx.destination); o.start(when); o.stop(when + 0.06);
      (this._clicks || (this._clicks = [])).push(o); if (deMetro) o._metro = true; o.onended = () => { const l = this._clicks, i = l ? l.indexOf(o) : -1; if (i >= 0) l.splice(i, 1); };
    }
    // metrónomo mientras suena: programa los golpes que caen en los próximos instantes (más por delante con la pestaña oculta,
    // porque el navegador frena los temporizadores). Sigue la rejilla de la base: compas() → { bpm, t0 }.
    _metro() {
      const on = !!this.metro || !!(this.rec && this.rec.opts.metronomo && this.metro === undefined); // el botón manda, también grabando
      if (!on || !this.playing) { if (this._mSig != null) this._callarMetro(); return; }
      const c = (this.compas && this.compas()) || { bpm: this.params.bpm || 120, t0: 0 }, beat = 60 / Math.max(20, c.bpm || 120);
      const ahora = this.position(), hasta = ahora + (typeof document !== 'undefined' && document.hidden ? 2.5 : 0.2), fin = this.rec ? 1200 : this.duracion();
      const desde = this.rec ? Math.max(ahora, this.p0) : ahora; // grabando, antes de «desde» suena la cuenta atrás, no esto
      let k = this._mSig != null && this._mBeat === beat ? this._mSig : Math.ceil((desde - c.t0) / beat - 1e-6);
      for (let t = c.t0 + k * beat; t < hasta && t <= fin; k++, t = c.t0 + k * beat) if (t >= desde - 0.005 && t >= 0) this._click(this.t0 + (t - this.p0), ((k % 4) + 4) % 4 === 0, true);
      this._mSig = k; this._mBeat = beat;
    }
    // todo = también la cuenta atrás (al parar); sin «todo», solo los golpes del metrónomo (al apagar su botón)
    _callarMetro(todo) { const l = this._clicks || []; for (const o of l.slice()) if (todo || o._metro) { try { o.stop(); } catch (e) { /* ya parado */ } } this._clicks = todo ? [] : l.filter((o) => !o._metro); this._mSig = null; }

    // ── grabación ──
    // opts: { desde, compases (cuenta atrás), entrada (segundos de canción antes de «desde», con tu voz de antes), metronomo, escucharme (con los efectos), stream, gananciaEntrada }
    async grabar(opts) {
      await this.resume();
      const ctx = this.ctx, sr = ctx.sampleRate;
      this.stop();
      const stream = opts.stream || await this.abrirMicro();
      this._estimar(stream.getAudioTracks()[0]); // la salida puede haber cambiado con la ventana abierta (Bluetooth)
      const mic = micSource(ctx, stream);
      const recNode = new AudioWorkletNode(ctx, 'vox-recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const mute = ctx.createGain(); mute.gain.value = 0; recNode.connect(mute); mute.connect(ctx.destination);
      mic.connect(recNode);
      const chunks = []; let first = -1; let total = 0;
      recNode.port.onmessage = (e) => {
        const d = e.data;
        if (d.type === 'start') first = d.frame;
        else if (d.type === 'chunk') { chunks.push(d.data); total += d.data.length; if (this.onRecChunk) this.onRecChunk(d.data, total); }
        else if (d.type === 'level' && this.onRecLevel) this.onRecLevel(d.pk);
        else if (d.type === 'done' && this._recDone) this._recDone();
      };
      let monitor = null;
      if (opts.escucharme) { monitor = ctx.createGain(); monitor.gain.value = 1; mic.connect(monitor); monitor.connect(this.node, 0, 0); }
      const cp = (this.compas && this.compas()) || { bpm: this.params.bpm || 120, t0: 0 }, beat = 60 / Math.max(20, cp.bpm || 120);
      const desde = Math.max(0, opts.desde || 0), entrada = Math.min(desde, Math.max(0, opts.entrada || 0)), pos0 = desde - entrada;
      const pre = Math.max(opts.compases ? (opts.compases * 4 + 1) * beat : 0, entrada);
      const T0 = ctx.currentTime + 0.25 + pre;
      this._clicks = [];
      // cuenta atrás: los últimos tiempos de la rejilla antes de «desde» (así enlaza con el metrónomo y con la base)
      if (opts.compases) { const u = Math.ceil((desde - cp.t0) / beat - 1e-6) - 1; for (let j = 0; j < opts.compases * 4; j++) { const k = u - j; this._click(T0 + (cp.t0 + k * beat - desde), ((k % 4) + 4) % 4 === 0); } }
      // el metrónomo durante la toma lo programa _metro() (en la rejilla de la base), igual que al reproducir
      // la base suena por la cadena (el alumno oye la mezcla), sin su voz anterior
      if (this.base) { const s = ctx.createBufferSource(); s.buffer = this.base; s.connect(this.node, 0, 1); if (pos0 < this.base.duration) s.start(T0 - entrada, pos0); this.srcB = s; }
      // grabando un coro: también suenan tu voz principal y los coros (por el bus de coros, que pasa por la misma cadena: la latencia no cambia)
      if (opts.oirVoces) this.srcC = [...(this.toma ? [{ buffer: this.vozBuf(this.toma), inicio: this.toma.inicio, vol: 0, pan: 0 }] : []), ...this.coros].map((c) => this._coroSrc(ctx, this.node, c, pos0, T0 - entrada));
      else if (entrada && this.toma) { // la entrada lleva tu voz de antes y se calla justo donde empiezas
        const t = this.toma, s = ctx.createBufferSource(), g = ctx.createGain(), r = { s, g, pn: null }; s.buffer = this.vozBuf(t); s.connect(g); g.connect(this.node, 0, 0); // por su cadena, como suena siempre
        if (pos0 < t.inicio) s.start(T0 - entrada + (t.inicio - pos0), 0); else if (pos0 - t.inicio < t.buffer.duration) s.start(T0 - entrada, pos0 - t.inicio);
        r.g.gain.setValueAtTime(1, T0 - 0.02); r.g.gain.linearRampToValueAtTime(0, T0); try { r.s.stop(T0 + 0.01); } catch (e) { /* ahí no había voz: no llegó a empezar */ } this.srcC = [r];
      }
      this.playing = true; this.t0 = T0; this.p0 = desde;
      this.rec = { stream, mic, recNode, mute, monitor, chunks, T0, desde, get first() { return first; }, get total() { return total; }, opts };
      this._tick(); // después de this.rec: grabando, el bucle no salta
      return this.rec;
    }

    async pararGrabacion() {
      const r = this.rec; if (!r) return null;
      this.rec = null; // una segunda llamada (doble clic) ya no hace nada
      clearTimeout(this._raf); this._callarMetro(true); // mientras llega el final, que no salte el bucle ni sigan los clics
      const ctx = this.ctx, sr = ctx.sampleRate;
      await new Promise((res) => { this._recDone = res; r.recNode.port.postMessage({ type: 'stop' }); setTimeout(res, 600); });
      this._recDone = null;
      this.stop();
      for (const o of this._clicks || []) { try { o.stop(); } catch (e) { /* ya parado */ } }
      r.mic.disconnect(); r.recNode.disconnect(); r.mute.disconnect(); if (r.monitor) r.monitor.disconnect();
      if (!r.opts.stream) r.stream.getTracks().forEach((t) => t.stop());
      if (r.first < 0 || r.total === 0) return null;
      const all = new Float32Array(r.total); let o = 0; for (const c of r.chunks) { all.set(c, o); o += c.length; }
      // posición en la canción de la muestra i: desde + (first + i)/sr − T0 − latencia.
      // La latencia incluye la de la cadena de efectos (la base que oyes pasa por ella).
      const lat = this.latenciaTotal() + this.latencia / sr;
      let inicio = r.desde + r.first / sr - r.T0 - lat;
      let skip = 0;
      if (inicio < r.desde) { skip = Math.round((r.desde - inicio) * sr); inicio = r.desde; } // fuera la cuenta atrás
      if (skip >= all.length) return null;
      const g = Math.pow(10, (r.opts.gananciaEntrada || 0) / 20);
      const buf = ctx.createBuffer(1, all.length - skip, sr), d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = all[i + skip] * g;
      return { buffer: buf, inicio, latencia: lat };
    }

    // ── calibración: clics por los altavoces → micro, mide la ida y vuelta real ──
    async calibrar(onInfo) {
      await this.resume();
      this.stop(); this.callarMonitor(true);
      try { return await this._calibrar(onInfo); } finally { this.callarMonitor(false); }
    }
    async _calibrar(onInfo) {
      const stream = await this.abrirMicro();
      try { return await this._medir(stream, onInfo); } finally { stream.getTracks().forEach((t) => t.stop()); }
    }
    async _medir(stream, onInfo) {
      const ctx = this.ctx, sr = ctx.sampleRate;
      const mic = micSource(ctx, stream);
      const recNode = new AudioWorkletNode(ctx, 'vox-recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const mute = ctx.createGain(); mute.gain.value = 0; recNode.connect(mute); mute.connect(ctx.destination); mic.connect(recNode);
      const chunks = []; let first = -1;
      const done = new Promise((res) => {
        recNode.port.onmessage = (e) => { const d = e.data; if (d.type === 'start') first = d.frame; else if (d.type === 'chunk') chunks.push(d.data); else if (d.type === 'done') res(); };
      });
      // tren de 8 golpes cortos y fuertes
      const T0 = ctx.currentTime + 0.6, gap = 0.45, N = 8;
      const clickBuf = ctx.createBuffer(1, Math.round(sr * 0.004), sr); const cb = clickBuf.getChannelData(0);
      for (let i = 0; i < cb.length; i++) cb[i] = (i % 2 ? -1 : 1) * 0.9 * (1 - i / cb.length);
      for (let k = 0; k < N; k++) { const s = ctx.createBufferSource(); s.buffer = clickBuf; s.connect(ctx.destination); s.start(T0 + k * gap); }
      if (onInfo) onInfo('Escuchando los clics…');
      await new Promise((r) => setTimeout(r, (0.6 + N * gap + 0.6) * 1000));
      recNode.port.postMessage({ type: 'stop' }); await Promise.race([done, new Promise((r) => setTimeout(r, 800))]);
      mic.disconnect(); recNode.disconnect(); mute.disconnect(); stream.getTracks().forEach((t) => t.stop());
      const total = chunks.reduce((a, c) => a + c.length, 0); const x = new Float32Array(total); let o = 0; for (const c of chunks) { x.set(c, o); o += c.length; }
      if (first < 0 || !total) throw new Error('No llegó audio del micrófono.');
      // detector de inicio: primera muestra que supera 8× el ruido en cada ventana
      let noise = 0; const nN = Math.min(x.length, Math.round(sr * 0.3)); for (let i = 0; i < nN; i++) noise = Math.max(noise, Math.abs(x[i]));
      const delays = [];
      for (let k = 0; k < N; k++) {
        const exp = Math.round((T0 + k * gap) * sr) - first;
        const a = Math.max(0, exp), b = Math.min(x.length, exp + Math.round(sr * 0.4));
        let pk = 0; for (let i = a; i < b; i++) pk = Math.max(pk, Math.abs(x[i]));
        if (pk < Math.max(noise * 6, 0.01)) continue;
        const thr = Math.max(noise * 4, pk * 0.35);
        for (let i = a; i < b; i++) if (Math.abs(x[i]) > thr) { delays.push((i - exp) / sr); break; }
      }
      if (delays.length < 4) throw new Error('No se oyeron bien los clics. Quita los auriculares, sube el volumen de los altavoces y acerca el micro.');
      delays.sort((p, q) => p - q);
      const med = delays[Math.floor(delays.length / 2)];
      const spread = delays[delays.length - 2] - delays[1];
      if (spread > 0.012) throw new Error('La medida no es estable (varía ' + Math.round(spread * 1000) + ' ms). Repite en silencio.');
      this.latInfo.calibrada = med; this.latInfo.calSalida = (ctx.outputLatency || 0) + (ctx.baseLatency || 0); this.guardarAjustes();
      return { latencia: med, medidas: delays.length, variacion: spread };
    }

    // ── render sin conexión (exportar) ──
    // o: { params, modo: 'mezcla'|'voz', onProgress(0..1, texto), objetivo (LUFS o null), picoReal, desde, hasta, sinCoros }
    // Rápido (Workers, varios núcleos); si algo falla, como siempre. → { chans, master, encendido, integrado, lra, truePeak… } (lo último, solo el rápido)
    async renderTodo(o) {
      await this.init();
      if (window.RenderVox && typeof Worker !== 'undefined' && !o.clasico) {
        const x = this._entradas(o);
        if (x) try { return await window.RenderVox.mezclar(Object.assign(x, { onProgress: o.onProgress, objetivo: o.objetivo, picoReal: o.picoReal })); }
        catch (e) { if (e && e.name === 'Cancelado') throw e; if (o.cancelada && o.cancelada()) throw window.RenderVox.cancelado(); console.warn('Exportación rápida no disponible: se usa la normal.', e); }
      }
      let chans, p = JSON.parse(JSON.stringify(o.params)), encendido = false;
      const pasos = o.objetivo === null || o.objetivo === undefined ? 1 : 3;
      for (let it = 0; it < pasos; it++) {
        chans = await this._renderClasico(Object.assign({}, o, { params: p, onProgress: (f) => o.onProgress && o.onProgress((it + f) / pasos, it ? 'Ajustando el volumen final (pasada ' + (it + 1) + ')…' : 'Mezclando…') }));
        if (pasos === 1) break;
        const I = D.analyzeLoudness(chans, this.sr).integrado; if (!isFinite(I)) break;
        const d = o.objetivo - I; if (Math.abs(d) < 0.25) break;
        const ng = D.clamp(p.master.ganancia + d, -24, 24); if (ng === p.master.ganancia || it === pasos - 1) break;
        p.master.ganancia = ng; if (!p.master.on) { p.master.on = true; encendido = true; }
      }
      return { chans, master: p.master, encendido };
    }
    async render(o) { return (await this.renderTodo(Object.assign({}, o, { objetivo: null }))).chans; }
    _modoParams(o) {
      const p = JSON.parse(JSON.stringify(o.params));
      if (o.modo === 'voz') { p.base.mute = true; p.master.on = false; p.master.ganancia = 0; p.base.hueco = 0; }
      return p;
    }
    _cola(p) {
      const fx = p.reverb.on ? p.reverb.decay * 1.6 : 0.3;
      return Math.min(10, Math.max(fx, p.delay.on ? D.colaEco(p.delay, p.bpm) : 0, 0.5));
    }
    // lo que entra en la mezcla, ya colocado en la canción (las mismas fuentes que _renderClasico); null = mejor el método de siempre
    _entradas(o) {
      const sr = this.sr, p = this._modoParams(o), t0 = Math.max(0, o.desde || 0), a0 = Math.round(t0 * sr);
      const dur = (o.hasta ? Math.min(o.hasta, this.duracion()) : this.duracion()) - t0 + this._cola(p), n = Math.ceil(dur * sr);
      const coros = o.sinCoros ? [] : this.coros, vb = this.toma ? this.vozBuf(this.toma, p) : null;
      if (!(n > 0) || [this.base, vb, ...coros.map((c) => this.vozBuf(c, p))].some((b) => b && b.sampleRate !== sr)) return null;
      const poner = (dst, src, ini, g) => { const d = Math.round(ini * sr) - a0, k0 = Math.max(0, -d), k1 = Math.min(src.length, n - d); for (let k = k0; k < k1; k++) dst[d + k] += src[k] * g; };
      const r = { fs: sr, params: p, n, voz: null, bl: null, br: null, cl: null, cr: null };
      if (vb) { r.voz = new Float32Array(n); poner(r.voz, vb.getChannelData(0), this.toma.inicio, 1); }
      if (this.base) {
        const tomar = (c) => this.base.getChannelData(Math.min(c, this.base.numberOfChannels - 1)).subarray(Math.min(a0, this.base.length), Math.min(this.base.length, a0 + n));
        r.bl = tomar(0); r.br = tomar(1);
      }
      if (coros.length) {
        r.cl = new Float32Array(n); r.cr = new Float32Array(n);
        for (const c of coros) { // volumen y panorama como en _coroSrc (StereoPanner con una fuente mono)
          const x = this.vozBuf(c, p).getChannelData(0), g = D.dbToLin(c.vol || 0), q = this.ctx.createStereoPanner ? (D.clamp((c.pan || 0) / 100, -1, 1) + 1) * Math.PI / 4 : null;
          poner(r.cl, x, c.inicio, q === null ? g : g * Math.cos(q)); poner(r.cr, x, c.inicio, q === null ? g : g * Math.sin(q));
        }
      }
      return r;
    }
    async _renderClasico(o) {
      await this.init();
      const sr = this.sr;
      const p = this._modoParams(o);
      const lat = new D.VoxEngine(sr).latency;
      const fx = p.reverb.on ? p.reverb.decay * 1.6 : 0.3;
      const tail = Math.min(10, Math.max(fx, p.delay.on ? D.colaEco(p.delay, p.bpm) : 0, 0.5));
      const t0 = Math.max(0, o.desde || 0); // trozo opcional (la mezcla automática solo mide un fragmento)
      const dur = (o.hasta ? Math.min(o.hasta, this.duracion()) : this.duracion()) - t0 + tail;
      const len = Math.ceil(dur * sr) + lat;
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const off = new OAC(2, len, sr);
      if (!off.audioWorklet) throw new Error('Este navegador es demasiado antiguo para exportar. Actualiza Safari (14.1 o más nuevo) o usa Chrome o Edge.');
      await off.audioWorklet.addModule(getWorkletURL());
      const node = new AudioWorkletNode(off, 'vox-processor', { numberOfInputs: 3, numberOfOutputs: 2, outputChannelCount: [2, 1], processorOptions: { params: p, offline: true } });
      node.connect(off.destination, 0);
      if (this.base && t0 < this.base.duration) { const s = off.createBufferSource(); s.buffer = this.base; s.connect(node, 0, 1); s.start(0, t0); }
      if (this.toma) {
        const t = this.toma, s = off.createBufferSource(); s.buffer = this.vozBuf(t, p); s.connect(node, 0, 0);
        if (t.inicio >= t0) s.start(t.inicio - t0); else if (t0 - t.inicio < t.buffer.duration) s.start(0, t0 - t.inicio);
      }
      if (!o.sinCoros) for (const c of this.coros) this._coroSrc(off, node, c, t0, 0, p); // la mezcla automática mide solo la principal
      let parar = null; const corte = new Promise((_, rej) => { parar = rej; }); corte.catch(() => {});
      // progreso: el render se detiene cada pocos segundos para avisar
      if (o.onProgress && off.suspend) {
        const step = Math.max(2, dur / 25);
        for (let t = step; t < len / sr; t += step) {
          off.suspend(t).then(() => { if (o.cancelada && o.cancelada()) { parar(window.RenderVox.cancelado()); return; } o.onProgress(t / (len / sr)); off.resume(); }).catch(() => {});
        }
      }
      const out = await Promise.race([off.startRendering(), corte]);
      const n = out.length - lat;
      return [out.getChannelData(0).subarray(lat, lat + n), out.getChannelData(1).subarray(lat, lat + n)];
    }

    async remuestrear(chans, de, a) {
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const n = Math.ceil(chans[0].length * a / de), off = new OAC(chans.length, n, a);
      const b = off.createBuffer(chans.length, chans[0].length, de); chans.forEach((c, i) => b.copyToChannel(c, i));
      const s = off.createBufferSource(); s.buffer = b; s.connect(off.destination); s.start(0);
      const r = await off.startRendering(); return [...Array(r.numberOfChannels)].map((_, i) => r.getChannelData(i));
    }

    // Voz sin efectos, colocada en su sitio de la canción (para el profesor o para otro programa)
    vozSeca() {
      const sr = this.sr, n = Math.ceil(this.duracion() * sr), x = new Float32Array(n);
      if (this.toma) { const d = this.toma.buffer.getChannelData(0), o = Math.round(this.toma.inicio * sr); for (let i = 0; i < d.length && o + i < n; i++) if (o + i >= 0) x[o + i] = d[i]; }
      return [x];
    }
  }

  Motor.compURL = getCompURL; // para las pruebas
  window.Motor = Motor;
})();
