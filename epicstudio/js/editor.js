/* EpicStudio Lite · editor de clips: pistas BASE, CONSOLIDADO y una por toma.
 * Solo dibuja y entiende el ratón, el dedo y el teclado. Los cambios los hace app.js (A.editar), que también los deshace. */
(function () {
  'use strict';
  const C = window.Clips, { h, icon, fmt, tiempo, Bar, Seg, Switch, toast } = window.UI;
  const REGLA = 24, ALTO = { base: 40, cons: 84, toma: 64, rec: 64 };

  // picos de cada grabación: el máximo de cada 256 muestras, calculado una vez
  const PASO = 256, cache = new WeakMap();
  function picosDe(buf) {
    let p = cache.get(buf); if (p) return p;
    p = new Float32Array(Math.ceil(buf.length / PASO));
    for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) {
      const x = buf.getChannelData(c);
      for (let k = 0, i = 0; k < p.length; k++) { let m = p[k]; for (const f = Math.min(x.length, i + PASO); i < f; i++) { const a = x[i] < 0 ? -x[i] : x[i]; if (a > m) m = a; } p[k] = m; }
    }
    cache.set(buf, p); return p;
  }
  function maximo(buf, a, b) { // máximo entre dos muestras
    a = Math.max(0, Math.floor(a)); b = Math.min(buf.length, Math.max(a + 1, Math.ceil(b))); let m = 0;
    if (b - a < PASO * 2) { const x = buf.getChannelData(0); for (let i = a; i < b; i++) { const v = x[i] < 0 ? -x[i] : x[i]; if (v > m) m = v; } return m; }
    const p = picosDe(buf); for (let k = Math.floor(a / PASO), f = Math.ceil(b / PASO); k < f; k++) if (p[k] > m) m = p[k];
    return m;
  }

  /** A: { S, motor, fuente(id), editar(cambios, sel), elegir(toma), seek(t), bucle(a,b), ocupado(), grab() → { desde, pos, picos, t0, paso } | null,
   *       play(), grabar(), inicio(), deshacer(), rehacer() } */
  window.EditorClips = function (A) {
    const S = A.S, motor = A.motor, sr = () => motor.sr;
    let pps = 0, sel = null, rango = null, modo = 'mover', iman = false, porta = null, rejPend = 0, previa = null, mov = null, arr = null, pistas = [], alto = 0, sucio = true, abierto = false, auto = true, ultimo = '';
    let total = 1; // segundos que caben en la cinta

    // ── piezas ──
    const cv = h('canvas', { tabindex: 0, role: 'application', 'aria-label': 'Pistas. Flechas izquierda y derecha: elegir clip. Alt y flechas: moverlo. S: cortar. C: llevar al consolidado. Suprimir: borrar.' });
    const largo = h('div', { class: 'edlargo' }, cv), caja = h('div', { class: 'edcaja' }, largo), cab = h('div', { class: 'edcab' });
    const B = (ic, txt, ayuda, fn, cls) => h('button', { class: 'btn sm ' + (cls || ''), 'aria-label': txt, ayuda, onclick: fn }, icon(ic), h('span', { class: 'lbltxt' }, txt));
    const bPlay = h('button', { class: 'tbtn play', 'aria-label': 'Reproducir', ayuda: 'Reproducir / pausa (barra espaciadora)', onclick: () => A.play() }, icon('play'));
    const bCortar = B('cut', 'Cortar', 'Corta por el cursor (tecla S). Si has marcado un trozo, corta por sus dos bordes. El audio no se toca: puedes volver a estirar los bordes.', () => cortar());
    const bCons = B('star', 'Al consolidado', 'Copia lo elegido a la pista CONSOLIDADO, en su mismo sitio (tecla C). La toma no cambia.', () => alConsolidado(), 'primary');
    const bDup = B('copy', 'Duplicar', 'Repite lo elegido justo después (tecla D).', () => duplicar());
    const bBorrar = B('trash', 'Borrar', 'Quita lo elegido (tecla Suprimir). Se puede deshacer.', () => borrar());
    const herr = Seg({ label: 'Herramienta', value: modo, options: [
      { v: 'mover', label: 'Mover', ayuda: 'Arrastra un clip para moverlo, o llévalo a otra pista para copiarlo. Arrastra sus bordes para recortarlo o recuperar lo recortado.' },
      { v: 'rango', label: 'Marcar trozo', ayuda: 'Arrastra por encima de una toma para marcar solo una frase. Después pulsa «Al consolidado».' }], onChange: (v) => { modo = v; pintarBotones(); sucio = true; } });
    const sIman = Switch({ label: 'Imán', value: false, ayuda: 'Apagado (de serie): los clips se mueven libres. Encendido: se pegan a la rejilla del compás (los tiempos de la base), al cursor y a los demás clips, y las flechas con Alt saltan de tiempo en tiempo.', onChange: (v) => { iman = v; sucio = true; pintarBotones(); } });
    const chipRej = h('span', { class: 'edrej', ayuda: 'La rejilla sale sola del tempo de la base. Si no cuadra, escribe el BPM de la canción en la casilla «BPM».' });
    const bVol = Bar({ label: 'Volumen del clip', min: -24, max: 12, def: 0, value: 0, step: 0.5, fmt: fmt.db, ayuda: 'Sube o baja solo estos clips, antes de los efectos.', onChange: (v) => prueba({ g: v }), onEnd: () => confirmar() });
    const bEnt = Bar({ label: 'Entrada suave', min: 0, max: 3, def: 0, value: 0, curve: 2, step: 0.01, fmt: (v) => fmt.ms(v * 1000), ayuda: 'El clip entra poco a poco. A 0 ya hay un fundido mínimo para que no haga clic.', onChange: (v) => prueba({ fi: Math.round(v * sr()) }), onEnd: () => confirmar() });
    const bSal = Bar({ label: 'Salida suave', min: 0, max: 3, def: 0, value: 0, curve: 2, step: 0.01, fmt: (v) => fmt.ms(v * 1000), ayuda: 'El clip se va poco a poco.', onChange: (v) => prueba({ fo: Math.round(v * sr()) }), onEnd: () => confirmar() });
    const filaClip = h('div', { class: 'edclip av hidden' }, bVol.el, bEnt.el, bSal.el);
    const pista = h('div', { class: 'tip edpista' });
    const el = h('div', { class: 'panel edpanel hidden' },
      h('div', { class: 'edbar' },
        h('div', { class: 'edtrans' }, h('button', { class: 'tbtn', 'aria-label': 'Al principio', ayuda: 'Volver al principio', onclick: () => A.inicio() }, icon('home')), bPlay,
          h('button', { class: 'tbtn rec', 'aria-label': 'Grabar', ayuda: 'Grabar (tecla R). Para una sola frase: arrastra en la regla para marcarla y pulsa aquí.', onclick: () => A.grabar() }, icon('rec')),
          h('button', { class: 'tbtn', 'aria-label': 'Deshacer', ayuda: 'Deshacer (Ctrl+Z)', onclick: () => A.deshacer() }, icon('undo')),
          h('button', { class: 'tbtn', 'aria-label': 'Rehacer', ayuda: 'Rehacer (Ctrl+Y)', onclick: () => A.rehacer() }, icon('redo'))),
        (herr.el.classList.add('av'), herr.el), bCortar, bCons, (bDup.classList.add('av'), bDup), bBorrar, (sIman.el.classList.add('av'), sIman.el), (chipRej.classList.add('av'), chipRej), h('div', { class: 'grow' }),
        h('div', { class: 'edtrans' }, h('button', { class: 'tbtn', 'aria-label': 'Alejar', ayuda: 'Ver más trozo de la canción', onclick: () => zoom(1 / 1.6) }, icon('zoomout')),
          h('button', { class: 'tbtn', 'aria-label': 'Ver todo', ayuda: 'Ver la canción entera', onclick: () => { auto = true; sucio = true; medir(); } }, icon('ancho')),
          h('button', { class: 'tbtn', 'aria-label': 'Acercar', ayuda: 'Ver más de cerca (también Ctrl + rueda)', onclick: () => zoom(1.6) }, icon('zoomin')))),
      h('div', { class: 'edpistas' }, cab, caja), filaClip, pista);

    // ── medidas ──
    function finTodo() { let d = motor.base ? motor.base.duration : 0; for (const t of S.tomas) d = Math.max(d, C.extremos(t.clips).b / sr()); const g = A.grab(); if (g) d = Math.max(d, g.pos + 1); return d; }
    function medir() {
      if (!abierto) return;
      const w = caja.clientWidth || 300; total = Math.max(4, finTodo() * 1.03 + 1);
      const min = w / total; if (auto || !pps || pps < min) pps = min; pps = Math.min(pps, 1500);
      const ancho = Math.max(w, Math.floor(total * pps + 0.01)), cabe = auto || ancho <= w + 1; largo.style.width = cabe ? '100%' : ancho + 'px'; largo.style.height = alto + 'px';
      cv.style.width = cabe ? '100%' : w + 'px'; cv.style.height = alto + 'px'; sucio = true;
    }
    function zoom(k, xc) {
      const w = caja.clientWidth, min = w / total;
      if (xc === undefined) { const xp = motor.position() * pps - caja.scrollLeft; xc = xp >= 0 && xp <= w ? xp : w / 2; } // el cursor se queda en su sitio
      const t = (caja.scrollLeft + xc) / pps; pps = Math.min(1500, Math.max(min, pps * k)); auto = pps <= min * 1.001;
      medir(); caja.scrollLeft = t * pps - xc; sucio = true;
    }
    const vivo = (t) => S.tomas.includes(t);
    const lista = (t) => (previa && previa.get(t)) || t.clips;
    const elegidos = () => (sel ? sel.t.clips.filter((c) => sel.ids.includes(c.id)) : []);
    const suena = (t) => S.tomas[S.tomaSel] === t;

    // ── rejilla del compás (02/12): sale del tempo de la base; se calcula una vez por base y BPM ──
    const rejCache = new WeakMap();
    function rejilla() {
      const b = motor.base; if (!b || !window.Analisis || !Analisis.compas) return null;
      const clave = () => S.params.bpm + (S.bpmManual ? 'm' : ''), c = rejCache.get(b);
      if ((!c || c.k !== clave()) && !rejPend) rejPend = setTimeout(() => {
        rejPend = 0; if (motor.base !== b) return; let r = null; const k = clave(); // el BPM de ahora, no el de cuando se pidió
        try { r = Analisis.compas(b, S.params.bpm, S.bpmManual); } catch (e) { r = null; }
        rejCache.set(b, { k, r }); sucio = true; pintarBotones();
      }, 80);
      return c ? c.r : null; // mientras se calcula la nueva, la de antes
    }
    // la rejilla ya, sin esperar (grabar, metrónomo): si no está calculada, se calcula ahora
    function rejillaYa() {
      const b = motor.base; if (!b || !window.Analisis || !Analisis.compas) return null;
      const k = S.params.bpm + (S.bpmManual ? 'm' : ''), c = rejCache.get(b); if (c && c.k === k) return c.r;
      let r = null; try { r = Analisis.compas(b, S.params.bpm, S.bpmManual); } catch (e) { r = null; }
      rejCache.set(b, { k, r }); sucio = true; return r;
    }
    // el paso más fino que se ve bien con este zoom: compás, tiempo, corchea o semicorchea
    function pasoRej(r, minPx) { const b = 60 / r.bpm; let p = b * 4; for (const x of [b * 4, b, b / 2, b / 4]) if (x * pps >= minPx) p = x; return p; }
    const rejImán = () => (iman ? rejilla() : null);
    function aRejilla(s) { const r = rejImán(); if (!r) return null; const p = pasoRej(r, 14) * sr(), o = r.t0 * sr(); return Math.round(o + Math.round((s - o) / p) * p); }
    const tRejilla = (t) => { const s = aRejilla(t * sr()); return s === null ? t : Math.max(0, s / sr()); };

    // ── cabeceras ──
    function pintar() { // al cambiar las tomas o los clips
      if (sel && (!vivo(sel.t) || !elegidos().length)) sel = null;
      if (sel) sel.ids = elegidos().map((c) => c.id);
      if (rango && !vivo(rango.t)) rango = null;
      if (!abierto) return;
      const g = A.grab();
      pistas = []; if (motor.base) pistas.push({ tipo: 'base' });
      pistas.push({ tipo: 'cons', t: S.cons });
      if (g) pistas.push({ tipo: 'rec' });
      for (const t of S.tomas.filter((x) => !x.cons).reverse()) pistas.push({ tipo: 'toma', t });
      let y = REGLA; for (const p of pistas) { p.y = y; p.h = ALTO[p.tipo]; y += p.h; } alto = y;
      cab.replaceChildren(h('div', { class: 'edh', style: { height: REGLA + 'px' } }), ...pistas.map((p) => {
        const nombre = p.tipo === 'base' ? 'Base' : p.tipo === 'rec' ? 'Grabando…' : p.t.nombre;
        const hay = p.t && vivo(p.t), act = S.tomas[S.tomaSel];
        return h('div', { class: 'edh ' + p.tipo + (p.t && hay && suena(p.t) ? ' suena' : ''), style: { height: p.h + 'px' } },
          h('div', { class: 'nm', title: nombre }, nombre),
          hay ? h('button', { class: 'btn sm' + (suena(p.t) ? ' on' : ''), 'aria-pressed': suena(p.t) ? 'true' : 'false', 'aria-label': (suena(p.t) ? 'Suena ' : 'Oír ') + nombre, ayuda: suena(p.t) ? 'Esta es la voz que suena y la que se exporta.' : 'Que suene esta (y sea la que se exporta). Las demás no se borran.', onclick: () => { if (!A.ocupado()) A.elegir(p.t); } }, suena(p.t) ? 'Suena' : p.t.coro ? 'Coro' : 'Oír')
            : p.tipo === 'cons' && act ? h('button', { class: 'btn sm', ayuda: 'Copia aquí la voz que suena ahora («' + act.nombre + '»). Después cambias solo las frases que quieras.', onclick: () => sembrar() }, 'Copiar mi voz') : null);
      }));
      medir(); pintarBotones();
    }
    function pintarBotones() {
      const n = elegidos().length, r = rango && rango.b > rango.a;
      bCons.disabled = !(n || r) || (sel || rango || {}).t === S.cons; bDup.disabled = !(n || r); bBorrar.disabled = !(n || r); bCortar.disabled = !S.tomas.length;
      filaClip.classList.toggle('hidden', !n);
      const rj = rejilla(); chipRej.textContent = rj ? '♩ ' + String(rj.bpm).replace('.', ',') + ' BPM' : ''; chipRej.classList.toggle('on', !!(rj && iman));
      if (n) { const c = elegidos()[0]; bVol.set(c.g); bEnt.set(c.fi / sr()); bSal.set(c.fo / sr()); }
      pista.textContent = !S.tomas.length ? 'Graba o carga tu voz: aparecerá aquí como una pista.'
        : r ? 'Trozo marcado en «' + rango.t.nombre + '»: ' + tiempo(rango.a / sr()) + ' a ' + tiempo(rango.b / sr()) + '.' + (rango.t === S.cons ? '' : ' Pulsa «Al consolidado» para usarlo.')
          : modo === 'rango' ? 'Arrastra por encima de una toma para marcar la frase que te gusta.'
            : n ? (sel.t === S.cons ? 'Arrastra para mover (con Alt, para copiarlo). Los bordes recortan; los cuadraditos de arriba hacen la entrada y la salida suaves.' : 'Arrástralo a CONSOLIDADO o pulsa «Al consolidado». Los bordes recortan; los cuadraditos de arriba hacen la entrada y la salida suaves.')
              : vivo(S.cons) ? 'CONSOLIDADO es tu voz buena: grabar no la cambia. Toca un clip para elegirlo.' : 'Lleva a CONSOLIDADO las frases que te gusten, o pulsa «Copiar mi voz» y cambia solo algunas. Grabar nunca lo cambia.';
    }

    // ── acciones ──
    const nuevos = () => (rango && rango.b > rango.a ? C.region(rango.t.clips, rango.a, rango.b) : elegidos().map((c) => Object.assign({}, c, { id: C.id() })));
    function hacer(cambios, selT, junta) { previa = mov = null; const ok = A.editar(cambios, selT, junta); sucio = true; return ok; }
    function cortar() {
      if (rango && rango.b > rango.a) { const t = rango.t; if (hacer(new Map([[t, C.cortar(C.cortar(t.clips, rango.a, null), rango.b, null)]]))) { sel = { t, ids: t.clips.filter((c) => c.ini >= rango.a && C.fin(c) <= rango.b).map((c) => c.id) }; rango = null; pintarBotones(); } return; }
      const pos = Math.round(motor.position() * sr()), t = sel ? sel.t : S.tomas[S.tomaSel]; if (!t) return;
      const l = C.cortar(t.clips, pos, sel ? sel.ids : null);
      if (l.length === t.clips.length) { toast(sel ? 'Pon el cursor dentro del clip elegido: se corta por ahí.' : 'Pon el cursor encima de un clip: se corta por ahí.', 'info', 3500); return; }
      const der = l.find((c) => c.ini === pos); if (hacer(new Map([[t, l]]))) { sel = { t, ids: [der.id] }; pintarBotones(); }
    }
    function alConsolidado() {
      const de = rango && rango.b > rango.a ? rango.t : sel && sel.t; if (!de || de === S.cons) return;
      const n = nuevos(); if (!n.length) { toast('En ese trozo no hay audio.', 'info', 2500); return; }
      llevar(S.cons, n);
    }
    function llevar(t, n) { // copia clips a otra pista; si el CONSOLIDADO estaba vacío, pasa a ser lo que suena
      const primero = t === S.cons && !vivo(t);
      if (!hacer(new Map([[t, C.colocar(t.clips, n)]]), primero ? t : undefined)) return;
      sel = { t, ids: n.map((c) => c.id) }; rango = null; pintarBotones();
      if (t === S.cons) toast(primero ? 'Primera frase en <b>CONSOLIDADO</b>. Ahora suena esa pista; para oír otra, pulsa «Oír».' : suena(t) ? 'Copiado a <b>CONSOLIDADO</b>.' : 'Copiado a <b>CONSOLIDADO</b>. Para escucharlo, pulsa su botón «Oír».', 'ok', 3500);
    }
    function sembrar() { const t = S.tomas[S.tomaSel]; if (!t || vivo(S.cons)) return; if (hacer(new Map([[S.cons, t.clips.map((c) => Object.assign({}, c, { id: C.id() }))]]), S.cons)) toast('«' + escapa(t.nombre) + '» copiada a <b>CONSOLIDADO</b>. Ya puedes cambiar frases sueltas.', 'ok', 4000); }
    const escapa = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    function duplicar() {
      const de = rango && rango.b > rango.a ? rango.t : sel && sel.t, n = nuevos(); if (!n.length) return;
      const d = rango && rango.b > rango.a ? rango.b - rango.a : C.extremos(n).b - C.extremos(n).a, l = n.map((c) => Object.assign(c, { ini: c.ini + d }));
      if (C.extremos(l).b > 1200 * sr()) { toast('La canción no puede pasar de 20 minutos.', 'warn', 3000); return; }
      if (hacer(new Map([[de, C.colocar(de.clips, l)]]))) { sel = { t: de, ids: l.map((c) => c.id) }; rango = null; pintarBotones(); }
    }
    function borrar() {
      const r = rango && rango.b > rango.a, t = r ? rango.t : sel && sel.t; if (!t) return;
      const l = r ? C.vaciar(t.clips, rango.a, rango.b) : C.borrar(t.clips, sel.ids), nombre = t.nombre;
      if (hacer(new Map([[t, l]]))) { sel = rango = null; pintarBotones(); if (!l.length) toast('«' + escapa(nombre) + '» se ha quedado vacía. Para recuperarla, pulsa Deshacer.', 'info', 4500); }
    }
    // pegar lo copiado (Ctrl+V) en el cursor: en la pista elegida, o en la de donde salió
    function pegarCopia() {
      const t = sel && vivo(sel.t) ? sel.t : porta.de === S.cons || vivo(porta.de) ? porta.de : S.tomas[S.tomaSel]; if (!t) return;
      const pos = Math.round(tRejilla(motor.position()) * sr()), n = porta.clips.filter((c) => A.fuente(c.f)).map((c) => Object.assign({}, c, { id: C.id(), ini: c.ini + pos }));
      if (!n.length) { toast('Lo copiado ya no existe (se borró su grabación).', 'info', 3000); return; }
      if (C.extremos(n).b > 1200 * sr()) { toast('La canción no puede pasar de 20 minutos.', 'warn', 3000); return; }
      llevar(t, n);
    }
    // volumen y fundidos: se ve al mover y se aplica al soltar
    function prueba(o) { if (!sel || A.ocupado()) return; previa = new Map([[sel.t, C.cambiar((previa && previa.get(sel.t)) || sel.t.clips, sel.ids, o)]]); sucio = true; }
    function confirmar() { const p = previa; if (p && !arr) { const [[t, l]] = [...p]; if (JSON.stringify(l) !== JSON.stringify(t.clips)) hacer(p, undefined, 'ajuste:' + sel.ids.join()); else previa = null; pintarBotones(); } }

    // ── ratón y dedo ──
    // la página puede llevar zoom (tamaño de la interfaz): se pasa a píxeles propios del lienzo
    function punto(e) { const r = cv.getBoundingClientRect(), k = r.width / (cv.clientWidth || 1) || 1; const x = (e.clientX - r.left) / k, y = (e.clientY - r.top) / k; return { x, y, t: Math.max(0, (x + caja.scrollLeft) / pps) }; }
    function donde(q, dedo) {
      if (q.y < REGLA) return { regla: true };
      const p = pistas.find((z) => q.y >= z.y && q.y < z.y + z.h) || null; if (!p || !p.t) return { p };
      const s = q.t * sr(), zona = (dedo ? 16 : 7) / pps * sr(); let c = null, lado = null;
      for (const x of p.t.clips) if (s >= x.ini && s < C.fin(x)) c = x;
      if (!c) for (const x of p.t.clips) if (s >= x.ini - zona && s < C.fin(x) + zona && (!dedo || (sel && sel.t === p.t && sel.ids.includes(x.id)))) return { p, c: x, lado: s < x.ini ? 'i' : 'd', elegido: !!sel && sel.t === p.t && sel.ids.includes(x.id) }; // el borde también se coge desde fuera
      const el2 = sel && sel.t === p.t && sel.ids.includes((c || {}).id);
      if (el2 && q.y < p.y + 3 + (dedo ? 22 : 14)) { // tiradores de los fundidos: arriba del clip elegido
        const px = (v) => v / sr() * pps, xs = s / sr() * pps, a = px(c.ini + c.fi), b = px(C.fin(c) - c.fo), r = dedo ? 16 : 8;
        if (Math.abs(xs - a - 4) < r && Math.abs(xs - a - 4) <= Math.abs(xs - b + 4)) return { p, c, lado: 'fi', elegido: true };
        if (Math.abs(xs - b + 4) < r) return { p, c, lado: 'fo', elegido: true };
      }
      if (c && (!dedo || el2) && c.dur > zona * 3) lado = s - c.ini < zona ? 'i' : C.fin(c) - s < zona ? 'd' : null;
      return { p, c, lado, elegido: !!el2 };
    }
    const agarra = (d) => d.regla || (modo === 'rango' && d.p && d.p.t) || (d.c && d.elegido);
    // con el dedo: lo que se puede arrastrar no desplaza la página; el resto, sí
    cv.addEventListener('touchstart', (e) => { if (e.touches.length === 1 && !A.ocupado() && agarra(donde(punto(e.touches[0]), true))) e.preventDefault(); }, { passive: false });
    cv.addEventListener('pointerdown', (e) => {
      if (e.button || arr || A.ocupado()) return;
      const dedo = e.pointerType === 'touch', q = punto(e), d = donde(q, dedo); cv.focus({ preventScroll: true });
      previa = null; arr = { id: e.pointerId, q, d, x: e.clientX, y: e.clientY, dedo, tipo: 'toque', ult: e, sumar: e.shiftKey || e.ctrlKey || e.metaKey, copiar: e.altKey };
      if (d.regla) arr.tipo = 'regla';
      else if (modo === 'rango' && d.p && d.p.t) arr.tipo = 'rango';
      else if (d.c && (!dedo || d.elegido)) {
        if (!arr.sumar && !d.elegido) { sel = { t: d.p.t, ids: [d.c.id] }; rango = null; pintarBotones(); sucio = true; }
        if (!arr.sumar) { arr.tipo = d.lado === 'fi' || d.lado === 'fo' ? 'fundido' : d.lado ? 'recorte' : 'mover'; arr.sel = elegidos(); arr.copias = arr.sel.map((c) => Object.assign({}, c, { id: C.id() })); }
      }
      if (arr.tipo !== 'toque' || !dedo) try { cv.setPointerCapture(e.pointerId); } catch (x) { /* el dedo ya se ha ido */ }
    });
    cv.addEventListener('pointermove', (e) => {
      if (arr && e.pointerId === arr.id) { arr.ult = e; mover(); return; }
      if (arr || e.pointerType === 'touch') return;
      const d = donde(punto(e), false); cv.style.cursor = d.regla ? 'col-resize' : modo === 'rango' && d.p && d.p.t ? 'text' : d.lado === 'fi' || d.lado === 'fo' ? 'nesw-resize' : d.lado ? 'ew-resize' : d.c ? (e.altKey ? 'copy' : 'grab') : 'default';
    });
    function mover() {
      const e = arr.ult, q = punto(e), s = sr();
      if (!arr.movido && Math.hypot(e.clientX - arr.x, e.clientY - arr.y) < 5) return;
      if (!arr.movido) { arr.movido = true; if (arr.tipo === 'rango') { sel = null; } }
      if (arr.tipo === 'regla') { const a = tRejilla(arr.q.t), b = tRejilla(q.t); A.bucle(Math.min(a, b), Math.min(finTodo(), Math.max(a, b))); }
      else if (arr.tipo === 'fundido') {
        const t = arr.d.p.t, c = t.clips.find((x) => x.id === arr.d.c.id); if (!c) return;
        const pos = Math.round(q.t * s), fi = arr.d.lado === 'fi', v = Math.max(0, Math.min(c.dur - (fi ? c.fo : c.fi), fi ? pos - c.ini : C.fin(c) - pos));
        previa = new Map([[t, C.cambiar(t.clips, [c.id], fi ? { fi: v } : { fo: v })]]); mov = { ids: [c.id] };
      }
      else if (arr.tipo === 'rango') { const t = arr.d.p.t, a = pegar(Math.round(arr.q.t * s), t, []), b = pegar(Math.round(q.t * s), t, []); rango = { t, a: Math.min(a, b), b: Math.max(a, b) }; pintarBotones(); }
      else if (arr.tipo === 'recorte') {
        const t = arr.d.p.t, c = arr.d.c, f = A.fuente(c.f), pos = pegar(Math.round(q.t * s), t, [c.id]);
        previa = new Map([[t, C.recortar(t.clips, c.id, arr.d.lado, pos, f.length, Math.round(0.02 * s))]]); mov = { ids: [c.id] };
      } else if (arr.tipo === 'mover') {
        const de = arr.d.p.t, p = pistas.find((z) => q.y >= z.y && q.y < z.y + z.h), a = p && p.t ? p.t : de, otra = a !== de;
        const ex = C.extremos(arr.sel), max = Math.round(1200 * s) - ex.b; let d = Math.round((q.t - arr.q.t) * s);
        if (iman) d = iman1(d, ex, a, otra ? [] : arr.sel.map((c) => c.id), otra);
        else if (otra && Math.abs(d) < 16 / pps * s) d = 0; // aun sin imán, al llevarla a otra pista cae en su mismo sitio (para juntar tomas)
        d = Math.min(max, Math.max(-ex.a, d));
        if (otra || arr.copiar) { const n = arr.copias.map((c) => Object.assign({}, c, { ini: c.ini + d })); previa = new Map([[a, C.colocar(a.clips, n)]]); mov = { ids: n.map((c) => c.id), a, n }; }
        else { previa = new Map([[de, C.mover(de.clips, arr.sel.map((c) => c.id), d)]]); mov = { ids: arr.sel.map((c) => c.id) }; }
      }
      sucio = true;
    }
    const imanes = (t, menos) => { const l = [0, Math.round(motor.position() * sr())]; if (motor.loop) l.push(Math.round(motor.loop.a * sr()), Math.round(motor.loop.b * sr())); for (const c of t.clips) if (!menos.includes(c.id)) l.push(c.ini, C.fin(c)); return l; };
    // con imán: un borde se pega a la línea de la rejilla más cercana, o a un clip, al cursor o al bucle si están más cerca (8 px)
    function pegar(pos, t, menos) {
      if (!iman) return pos; const g = aRejilla(pos); let m = g === null ? pos : g, dm = g === null ? 8 / pps * sr() : Math.min(8 / pps * sr(), Math.abs(g - pos));
      for (const x of imanes(t, menos)) if (Math.abs(x - pos) < dm) { dm = Math.abs(x - pos); m = x; }
      return m;
    }
    // al mover, con rejilla el clip salta de línea en línea SIN perder su sitio respecto al compás (lo que se cantó a tiempo sigue a tiempo);
    // si su principio o su final queda a 8 px de otro clip, del cursor o del bucle, se pega ahí. Al cambiar de pista, primero a su sitio de origen.
    function iman1(d, ex, t, menos, otra) {
      const r = 8 / pps * sr(); if (otra && Math.abs(d) < r * 2) return 0;
      const rj = rejImán(), P = rj ? pasoRej(rj, 14) * sr() : 0; let m = d, dm = r;
      if (P) { m = Math.round(Math.round(d / P) * P); dm = Math.min(r, Math.abs(m - d)); }
      for (const x of imanes(t, menos)) for (const b of [ex.a, ex.b]) { const q = x - b; if (Math.abs(q - d) < dm) { dm = Math.abs(q - d); m = q; } }
      return m;
    }
    function soltar(e) {
      if (!arr || e.pointerId !== arr.id) return; const a = arr, p = previa, mv = mov; arr = null;
      if (a.movido) {
        if (a.tipo === 'regla') { if (motor.loop && motor.loop.b - motor.loop.a < 0.3) A.bucle(null); }
        else if (a.tipo === 'rango') { if (rango && (rango.b - rango.a) / sr() < 0.02) rango = null; }
        else if (p && mv && mv.a) llevar(mv.a, mv.n);
        else if (p) hacer(p);
      } else {
        const d = a.d;
        if (a.tipo === 'rango') { rango = null; A.seek(tRejilla(a.q.t)); }
        else if (d.c && a.sumar && sel && sel.t === d.p.t) { sel.ids = d.elegido ? sel.ids.filter((x) => x !== d.c.id) : sel.ids.concat(d.c.id); if (!sel.ids.length) sel = null; rango = null; }
        else if (d.c) { sel = { t: d.p.t, ids: [d.c.id] }; rango = null; if (!motor.playing) A.seek(tRejilla(a.q.t)); }
        else { A.seek(tRejilla(a.q.t)); if (!d.regla) sel = rango = null; }
      }
      previa = mov = null; pintarBotones(); sucio = true;
    }
    function cancelar() { if (!arr) return false; if (arr.tipo === 'rango') rango = null; arr = previa = mov = null; pintarBotones(); sucio = true; return true; }
    cv.addEventListener('pointerup', soltar);
    cv.addEventListener('lostpointercapture', (e) => { if (arr && e.pointerId === arr.id) setTimeout(() => { if (arr && arr.id === e.pointerId) cancelar(); }, 0); });
    cv.addEventListener('pointercancel', (e) => { if (arr && e.pointerId === arr.id) cancelar(); });
    caja.addEventListener('scroll', () => { sucio = true; }, { passive: true });
    caja.addEventListener('wheel', (e) => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); zoom(e.deltaY < 0 ? 1.25 : 0.8, punto(e).x); }, { passive: false });

    // ── teclado: true = ya está hecho ──
    function tecla(e) {
      if (!abierto) return false; const k = e.key.toLowerCase();
      if (k === 'escape') { if (cancelar()) return true; if (sel || rango) { sel = rango = null; pintarBotones(); sucio = true; return true; } return false; }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ['c', 'x', 'v'].includes(k) && !arr && !A.ocupado()) {
        if (String((window.getSelection && window.getSelection()) || '').length) return false; // copiar un texto de la página
        if (k === 'v') return !!porta && (pegarCopia(), true);
        const n = nuevos(); if (!n.length) return false;
        const r = rango && rango.b > rango.a, a0 = r ? rango.a : C.extremos(n).a;
        porta = { de: r ? rango.t : sel.t, clips: n.map((c) => Object.assign({}, c, { ini: c.ini - a0 })) };
        if (k === 'x') borrar(); else toast('Copiado. Pon el cursor donde quieras y pulsa <b>Ctrl+V</b>.', 'info', 2500);
        return true;
      }
      if (arr || A.ocupado() || e.ctrlKey || e.metaKey) return false;
      if (document.activeElement && document.activeElement.closest && document.activeElement.closest('[role="slider"]')) return false; // esas teclas son de la perilla
      const enCinta = document.activeElement === cv;
      if ((k === 'arrowleft' || k === 'arrowright') && (enCinta || (e.altKey && sel))) {
        const s = k === 'arrowright' ? 1 : -1;
        if (e.altKey) { // con imán y rejilla: un tiempo (con Mayúsculas, un compás); sin imán: 10 ms (100 ms)
          if (!sel) return true; const rj = rejImán(), paso = rj ? (e.shiftKey ? 240 / rj.bpm : pasoRej(rj, 14)) : e.shiftKey ? 0.1 : 0.01;
          hacer(new Map([[sel.t, C.mover(sel.t.clips, sel.ids, s * Math.round(paso * sr()))]]), undefined, 'mover:' + sel.ids.join()); return true;
        }
        const t = sel ? sel.t : S.tomas[S.tomaSel]; if (!t) return false;
        const i = sel ? t.clips.findIndex((c) => c.id === sel.ids[0]) + s : 0, c = t.clips[Math.max(0, Math.min(t.clips.length - 1, i))];
        sel = { t, ids: [c.id] }; rango = null; if (!motor.playing) A.seek(c.ini / sr()); pintarBotones(); sucio = true; return true;
      }
      if (e.altKey) return false;
      if (e.repeat && ['s', 'c', 'd', 'delete', 'backspace'].includes(k)) return true; // mantenerla pulsada no repite
      if (k === 's') { cortar(); return true; }
      if (k === 'c') { alConsolidado(); return true; }
      if (k === 'd') { duplicar(); return true; }
      if ((k === 'delete' || k === 'backspace') && (sel || rango)) { borrar(); return true; }
      return false;
    }

    // ── dibujo ──
    function dibujar() {
      const w = cv.clientWidth, r = cv.getBoundingClientRect(); if (!w || !alto) return;
      const k = Math.max(1, r.width / w * (window.devicePixelRatio || 1)), W = Math.round(w * k), H = Math.round(alto * k);
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const g = cv.getContext('2d'); g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, w, alto);
      const x0 = caja.scrollLeft, X = (s) => s / sr() * pps - x0, Xs = (t) => t * pps - x0;
      // regla
      g.fillStyle = 'rgba(255,255,255,0.05)'; g.fillRect(0, 0, w, REGLA); g.font = '10px JetBrains Mono, monospace'; g.textBaseline = 'top';
      const rj = rejilla();
      if (rj) { // compases: números en la regla y líneas (compás, tiempo y, de cerca, corcheas y semicorcheas); con imán se ven más
        const bt = 60 / rj.bpm, bar = bt * 4, fino = pasoRej(rj, 6), k0 = iman ? 1.6 : 1;
        let cada = 1; while (cada * bar * pps < 34) cada *= 2;
        const i0 = Math.floor((x0 / pps - rj.t0) / fino) - 1;
        for (let i = i0; ; i++) {
          const t = rj.t0 + i * fino, x = Xs(t); if (x > w) break; if (t < 0 || x < -1) continue;
          const nb = (t - rj.t0) / bar, esBar = Math.abs(nb - Math.round(nb)) < 1e-6, nt = (t - rj.t0) / bt, esT = Math.abs(nt - Math.round(nt)) < 1e-6;
          g.fillStyle = esBar ? `rgba(255,255,255,${0.10 * k0})` : esT ? `rgba(255,255,255,${0.045 * k0})` : `rgba(255,255,255,${0.022 * k0})`; g.fillRect(Math.round(x), REGLA, 1, alto);
          if (esBar && Math.round(nb) % cada === 0) { g.fillStyle = '#a8968f'; g.fillRect(Math.round(x), 0, 1, 9); g.fillText(String(Math.round(nb) + 1), x + 4, 6); }
          else if (esT && bt * pps >= 10) { g.fillStyle = 'rgba(168,150,143,0.6)'; g.fillRect(Math.round(x), REGLA - 5, 1, 5); }
        }
      } else {
        const paso = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((z) => z * pps >= 70) || 600;
        for (let t = Math.floor(x0 / pps / paso) * paso; Xs(t) < w; t += paso) { const x = Xs(t); g.fillStyle = 'rgba(255,255,255,0.05)'; g.fillRect(x, REGLA, 1, alto); g.fillStyle = '#a8968f'; g.fillRect(x, 0, 1, 7); g.fillText(paso < 1 ? tiempo(t) : tiempo(t).replace(/,\d$/, ''), x + 4, 6); }
      }
      for (const p of pistas) {
        const on = p.tipo === 'base' || p.tipo === 'rec' || suena(p.t) || (p.t.coro && vivo(p.t));
        g.fillStyle = p.tipo === 'cons' ? 'rgba(242,193,78,0.07)' : 'rgba(255,255,255,0.015)'; g.fillRect(0, p.y, w, p.h);
        g.fillStyle = '#322423'; g.fillRect(0, p.y + p.h - 1, w, 1);
        if (p.tipo === 'base') onda(g, motor.base, 0, 0, motor.base.length, p.y + 3, p.h - 6, w, X, 'rgba(227,169,156,0.55)', 1);
        else if (p.tipo === 'rec') enVivo(g, p, w, Xs);
        else {
          const l = lista(p.t);
          if (!l.length) { g.fillStyle = '#a8968f'; g.font = '12px Inter, sans-serif'; g.fillText(w < 420 ? 'Arrastra aquí tus frases buenas' : 'Arrastra aquí las frases que te gusten. Grabar nunca cambia esta pista.', 12, p.y + p.h / 2 - 7); }
          for (const c of l) clip(g, p, c, w, X, on);
          if (rango && rango.t === p.t) { const a = X(rango.a), b = X(rango.b); g.fillStyle = 'rgba(63,182,198,0.28)'; g.fillRect(a, p.y, b - a, p.h); g.fillStyle = '#3fb6c6'; g.fillRect(a, p.y, 1.5, p.h); g.fillRect(b - 1.5, p.y, 1.5, p.h); }
        }
      }
      if (motor.loop) { const a = Xs(motor.loop.a), b = Xs(motor.loop.b); g.fillStyle = 'rgba(63,182,198,0.09)'; g.fillRect(a, REGLA, b - a, alto); g.fillStyle = 'rgba(63,182,198,0.55)'; g.fillRect(a, 0, b - a, REGLA); }
      const xp = Xs(motor.position()); if (xp > -8 && xp < w + 8) { g.fillStyle = '#fff'; g.fillRect(xp - 0.75, 0, 1.5, alto); g.beginPath(); g.moveTo(xp - 6, 0); g.lineTo(xp + 6, 0); g.lineTo(xp, 9); g.fill(); }
    }
    function onda(g, buf, ini, off, dur, y, hh, w, X, color, amp, env) {
      const a = Math.max(0, Math.floor(X(ini))), b = Math.min(w, Math.ceil(X(ini + dur))), m = sr() / pps, x0 = caja.scrollLeft, med = y + hh / 2; g.fillStyle = color; g.beginPath();
      for (let x = a; x < b; x++) { const s = (x + x0) * m - ini, q0 = Math.max(0, s), q1 = Math.min(dur, s + m); if (q1 <= q0) continue; const v = Math.min(1, maximo(buf, off + q0, off + q1) * amp * (env ? env(q0) : 1)); const z = Math.max(0.5, v * hh / 2); g.rect(x, med - z, 1, z * 2); }
      g.fill();
    }
    function clip(g, p, c, w, X, on) {
      const a = X(c.ini), b = X(C.fin(c)); if (b < 0 || a > w) return; const buf = A.fuente(c.f); if (!buf) return;
      const es = (sel && sel.t === p.t && sel.ids.includes(c.id)) || (mov && mov.ids.includes(c.id)), cons = p.tipo === 'cons', y = p.y + 3, hh = p.h - 7;
      g.globalAlpha = on || es ? 1 : 0.6;
      g.fillStyle = cons ? 'rgba(242,193,78,0.20)' : 'rgba(208,32,46,0.22)'; g.fillRect(a, y, Math.max(1, b - a), hh);
      const gan = Math.pow(10, c.g / 20), pico = Math.max(0.08, picoDe(buf));
      onda(g, buf, c.ini, c.off, c.dur, y + 2, hh - 4, w, X, cons ? 'rgba(255,221,140,0.9)' : 'rgba(255,130,138,0.9)', gan * 0.95 / pico, c.fi || c.fo ? (s) => Math.min(1, c.fi ? s / c.fi : 1, c.fo ? (c.dur - s) / c.fo : 1) : null);
      g.strokeStyle = es ? '#fff' : cons ? 'rgba(242,193,78,0.75)' : 'rgba(255,120,130,0.6)'; g.lineWidth = es ? 2 : 1; g.strokeRect(a + 0.5, y + 0.5, Math.max(1, b - a - 1), hh - 1);
      if (c.fi || c.fo) { g.strokeStyle = 'rgba(255,255,255,0.75)'; g.lineWidth = 1; g.beginPath(); if (c.fi) { g.moveTo(a, y + hh); g.lineTo(X(c.ini + c.fi), y); } if (c.fo) { g.moveTo(X(C.fin(c) - c.fo), y); g.lineTo(b, y + hh); } g.stroke(); }
      if (es && b - a > 24) {
        g.fillStyle = '#fff'; g.fillRect(a + 3, y + hh / 2 - 9, 2, 18); g.fillRect(b - 5, y + hh / 2 - 9, 2, 18);
        // tiradores de entrada y salida suaves (arriba)
        const fa = Math.min(b - 8, X(c.ini + c.fi)), fb = Math.max(a + 1, X(C.fin(c) - c.fo) - 7);
        g.fillStyle = '#fff'; g.strokeStyle = 'rgba(14,9,9,0.9)'; g.lineWidth = 1;
        for (const z of [fa, fb]) { g.fillRect(z, y + 1, 7, 7); g.strokeRect(z + 0.5, y + 1.5, 6, 6); }
      }
      if (b - a > 60) { g.save(); g.beginPath(); g.rect(a, y, b - a, hh); g.clip(); g.font = '600 10px Inter, sans-serif'; const n = (A.nombreFuente(c.f) || '') + (c.g ? ' · ' + fmt.db(c.g) : ''), nx = Math.max(a, 0) + (es ? 10 : 1); g.fillStyle = 'rgba(14,9,9,0.78)'; g.fillRect(nx, y + 1, g.measureText(n).width + 9, 14); g.fillStyle = '#f2e9e4'; g.fillText(n, nx + 4, y + 3); g.restore(); }
      g.globalAlpha = 1;
    }
    const picosMax = new WeakMap();
    function picoDe(buf) { let m = picosMax.get(buf); if (m === undefined) { m = 0; const p = picosDe(buf); for (let i = 0; i < p.length; i++) if (p[i] > m) m = p[i]; picosMax.set(buf, m); } return m; }
    function enVivo(g, p, w, Xs) {
      const r = A.grab(); if (!r) return; const a = Xs(r.desde), b = Xs(Math.max(r.desde, r.pos)), med = p.y + p.h / 2;
      g.fillStyle = 'rgba(208,32,46,0.25)'; g.fillRect(a, p.y + 3, b - a, p.h - 7); g.fillStyle = '#ff828a';
      for (let i = 0; i < r.picos.length; i++) { const t = r.t0 + i * r.paso; if (t < r.desde) continue; const x = Xs(t); if (x < -2 || x > w) continue; const z = Math.max(0.5, Math.min(1, r.picos[i]) * (p.h - 10) / 2); g.fillRect(x, med - z, Math.max(1, r.paso * pps), z * 2); }
    }
    // cada fotograma: solo se vuelve a dibujar si algo ha cambiado
    function frame() {
      if (!abierto || !el.isConnected) return;
      const g = A.grab(); if (!!g !== pistas.some((p) => p.tipo === 'rec')) pintar();
      if (g && finTodo() > total - 0.5) medir();
      const w = caja.clientWidth; if (cv.clientWidth !== w) medir();
      if (arr && arr.movido && arr.tipo !== 'toque') { // al arrastrar hasta el borde, la cinta avanza
        const x = punto(arr.ult).x, v = x < 24 ? -10 : x > w - 24 ? 10 : 0; if (v) { const s0 = caja.scrollLeft; caja.scrollLeft += v; if (caja.scrollLeft !== s0) mover(); }
      } else if (!arr && (motor.playing || g)) { const x = motor.position() * pps - caja.scrollLeft; if ((x > w - 10 || x < -4) && total * pps > w + 2) caja.scrollLeft = Math.max(0, motor.position() * pps - w * 0.15); }
      const l = motor.loop, ahora = motor.position().toFixed(3) + '|' + (l ? l.a + '-' + l.b : '') + '|' + w + '|' + motor.playing + '|' + S.params.bpm + S.bpmManual + (motor.base ? motor.base.length : 0);
      if (motor.playing !== bPlay._on) { bPlay._on = motor.playing; bPlay.replaceChildren(icon(motor.playing && !g ? 'pause' : 'play')); }
      if (sucio || ahora !== ultimo || g) { sucio = false; ultimo = ahora; dibujar(); }
    }
    return {
      el, pintar, frame, tecla, get abierto() { return abierto; },
      abrir(si) { abierto = !!si; el.classList.toggle('hidden', !abierto); if (abierto) { pintar(); requestAnimationFrame(medir); } else { cancelar(); previa = null; } },
      elegirTodo(t) { sel = { t, ids: t.clips.map((c) => c.id) }; rango = null; pintar(); },
      reiniciar() { cancelar(); sel = rango = previa = null; auto = true; caja.scrollLeft = 0; pintar(); },
      // modo sencillo: lo que allí no se ve (Marcar trozo, imán) se apaga, para que no actúe escondido
      sencillo() { cancelar(); rango = null; if (modo !== 'mover') { modo = 'mover'; herr.set('mover'); } if (iman) { iman = false; sIman.set(false); } pintarBotones(); sucio = true; },
      medir, rejilla, rejillaYa, get estado() { return { sel, rango, pps, pistas, modo, previa, iman, rej: rejilla() }; },
    };
  };
})();
