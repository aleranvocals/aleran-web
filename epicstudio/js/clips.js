/* EpicStudio Lite · clips: cortar, mover, recortar y juntar trozos de grabaciones SIN tocar nunca el audio original.
 * Un clip es una ventana a una grabación («fuente»):
 *   { id, f (fuente), off (dónde empieza dentro de ella), dur, ini (dónde suena en la canción), g (dB), fi, fo (fundidos) }
 * off, dur, ini, fi y fo van en muestras enteras. Una pista es una lista de clips ordenada y sin solapes.
 * Todas las funciones devuelven listas nuevas: deshacer es volver a poner la de antes. */
(function () {
  'use strict';
  let n = 0;
  const id = (p) => (p || 'c') + Date.now().toString(36) + (n++).toString(36) + Math.floor(Math.random() * 46656).toString(36);
  const fin = (c) => c.ini + c.dur;
  const MINI = 220; // por debajo de esto (unos 5 ms) un resto no se oye, pero podría hacer clic: no se deja
  const orden = (l) => l.slice().sort((a, b) => a.ini - b.ini);
  const copia = (c, o) => Object.assign({}, c, o);
  const entero = (f, largo, ini) => ({ id: id(), f, off: 0, dur: largo, ini: Math.max(0, Math.round(ini || 0)), g: 0, fi: 0, fo: 0 });
  // los fundidos nunca se pisan ni pasan del clip
  function ajustarFundidos(c) {
    let fi = Math.max(0, Math.round(c.fi || 0)), fo = Math.max(0, Math.round(c.fo || 0));
    fi = Math.min(fi, c.dur); fo = Math.min(fo, c.dur - fi);
    return fi === c.fi && fo === c.fo ? c : copia(c, { fi, fo });
  }
  // parte de un clip entre a y b (tiempos de la canción); null si no queda nada
  function parte(c, a, b, nuevoId) {
    const x = Math.max(a, c.ini), y = Math.min(b, fin(c)); if (y <= x) return null;
    if (x === c.ini && y === fin(c)) return nuevoId ? copia(c, { id: id() }) : c;
    return ajustarFundidos(copia(c, { id: nuevoId ? id() : c.id, off: c.off + (x - c.ini), dur: y - x, ini: x, fi: x === c.ini ? c.fi : 0, fo: y === fin(c) ? c.fo : 0 }));
  }
  // deja libre el trozo a–b (los clips que lo cruzan se recortan o se parten)
  function vaciar(lista, a, b) {
    const r = [];
    for (const c of lista) {
      if (fin(c) <= a || c.ini >= b) { r.push(c); continue; }
      let izq = parte(c, c.ini, a); if (izq && izq.dur < MINI) izq = null;
      let der = parte(c, b, fin(c), !!izq); if (der && der.dur < MINI) der = null;
      if (izq) r.push(izq); if (der) r.push(der);
    }
    return orden(r);
  }
  // pone clips encima de lo que haya: lo de debajo se recorta
  function colocar(lista, nuevos) {
    let r = lista;
    for (const c of orden(nuevos)) { r = vaciar(r, c.ini, fin(c)); r = orden(r.concat([c])); }
    return r;
  }
  function cortar(lista, pos, ids) { // ids: solo esos (null = todos los que haya en ese punto)
    const r = [];
    for (const c of lista) {
      if (pos >= c.ini + MINI && pos <= fin(c) - MINI && (!ids || ids.includes(c.id))) { r.push(parte(c, c.ini, pos), parte(c, pos, fin(c), true)); } else r.push(c);
    }
    return r;
  }
  const borrar = (lista, ids) => lista.filter((c) => !ids.includes(c.id));
  const region = (lista, a, b) => lista.map((c) => parte(c, a, b, true)).filter(Boolean); // copias con id nuevo
  // mueve en el tiempo (nunca antes del segundo 0)
  function mover(lista, ids, d) {
    const sel = lista.filter((c) => ids.includes(c.id)); if (!sel.length) return lista;
    d = Math.max(Math.round(d), -Math.min(...sel.map((c) => c.ini)));
    if (!d) return lista;
    return colocar(borrar(lista, ids), sel.map((c) => copia(c, { ini: c.ini + d })));
  }
  // mueve la pista entera; lo que quede antes del segundo 0 se recorta
  const desplazar = (lista, d) => lista.map((c) => parte(copia(c, { ini: c.ini + Math.round(d) }), 0, Infinity)).filter(Boolean);
  // arrastra un borde. lado 'i' o 'd'; pos = nuevo borde en la canción; largo = largo de la fuente; min = duración mínima
  function recortar(lista, cid, lado, pos, largo, min) {
    const c = lista.find((x) => x.id === cid); if (!c) return lista;
    pos = Math.round(pos); min = Math.min(min, c.dur); let nuevo;
    if (lado === 'i') {
      const a = Math.min(Math.max(pos, 0, c.ini - c.off), fin(c) - min), d = a - c.ini;
      nuevo = copia(c, { ini: a, off: c.off + d, dur: c.dur - d });
    } else {
      const b = Math.max(Math.min(pos, c.ini + largo - c.off), c.ini + min);
      nuevo = copia(c, { dur: b - c.ini });
    }
    return colocar(borrar(lista, [cid]), [ajustarFundidos(nuevo)]);
  }
  const cambiar = (lista, ids, o) => lista.map((c) => (ids.includes(c.id) ? ajustarFundidos(copia(c, o)) : c));
  const extremos = (lista) => (lista.length ? { a: Math.min(...lista.map((c) => c.ini)), b: Math.max(...lista.map(fin)) } : { a: 0, b: 0 });
  // dos trozos seguidos de la misma grabación, sin cambios: se oyen como antes de cortarlos
  const seguidos = (p, c) => p.f === c.f && fin(p) === c.ini && p.off + p.dur === c.off && p.g === c.g && !p.fo && !c.fi;
  // la grabación entera sin tocar (entonces no hay que componer nada). largo(f) = largo de la fuente
  function sinTocar(lista, largo) {
    if (!lista.length) return false; const l = orden(lista), c0 = l[0], u = l[l.length - 1];
    if (c0.off !== 0 || u.off + u.dur !== largo(u.f) || c0.g || c0.fi || u.fo) return false;
    for (let i = 1; i < l.length; i++) if (!seguidos(l[i - 1], l[i])) return false;
    return true;
  }
  /** compone la pista: fuente(f) → Float32Array. Sin clics: fundido de 3 ms en los bordes sueltos y cruce de 12 ms donde dos clips se tocan
      (con audio de la propia grabación a cada lado, si lo hay). Devuelve { x, ini } */
  function componer(lista, fuente, sr) {
    const l = orden(lista); if (!l.length) return { x: new Float32Array(0), ini: 0 };
    const e = extremos(l), x = new Float32Array(e.b - e.a), H = Math.round(0.006 * sr), M = Math.round(0.003 * sr), SEN = Math.PI / 2;
    l.forEach((c, k) => {
      const src = fuente(c.f); if (!src) return;
      const p = l[k - 1], q = l[k + 1], g = Math.pow(10, (c.g || 0) / 20);
      const junto = (u, v) => u && v && fin(u) === v.ini, cruce = (u, v) => junto(u, v) && !seguidos(u, v) && !u.fo && !v.fi, mitad = c.dur >> 1;
      // izquierda: [a0, a1) es la zona del fundido (a0 puede empezar antes del clip); derecha: igual con [b0, b1)
      let a0 = 0, a1 = 0, b0 = c.dur, b1 = c.dur;
      if (cruce(p, c)) { a0 = -Math.min(H, c.off, p.dur >> 1); a1 = Math.min(H, mitad); }
      else if (!(junto(p, c) && seguidos(p, c))) a1 = Math.min(Math.max(c.fi || 0, M), c.fi ? c.dur : mitad);
      if (cruce(c, q)) { b1 = c.dur + Math.max(0, Math.min(H, src.length - c.off - c.dur, q.dur >> 1)); b0 = c.dur - Math.min(H, mitad); }
      else if (!(junto(c, q) && seguidos(c, q))) b0 = c.dur - Math.min(Math.max(c.fo || 0, M), c.fo ? c.dur : mitad);
      // si a los dos lados suena el mismo audio en el mismo sitio (solo cambia el volumen), el cruce es lineal: sumado no sube
      const mismo = (u, v) => cruce(u, v) && u.f === v.f && u.off - u.ini === v.off - v.ini, mi = mismo(p, c), md = mismo(c, q);
      const la = a1 - a0, lb = b1 - b0, o = c.ini - e.a;
      for (let i = a0; i < b1; i++) {
        const j = c.off + i, d = o + i; if (j < 0 || j >= src.length || d < 0 || d >= x.length) continue;
        let w = g;
        if (i < a1 && la > 0) { const z = Math.sin((i - a0 + 0.5) / la * SEN); w *= mi ? z * z : z; }
        if (i >= b0 && lb > 0) { const z = Math.cos((i - b0 + 0.5) / lb * SEN); w *= md ? z * z : z; }
        x[d] += src[j] * w;
      }
    });
    return { x, ini: e.a };
  }
  // comprueba lo que viene de una sesión guardada (nunca se fía de ella). largos: Map fuente → largo; k = cambio de frecuencia de muestreo
  function revisar(lista, largos, k) {
    const r = [], num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d); k = k || 1;
    for (const c of Array.isArray(lista) ? lista : []) {
      const L = c && largos.get(c.f); if (!L) continue;
      // se redondean los bordes (no las duraciones) y la distancia a la grabación: dos trozos que se tocaban se siguen tocando
      const i0 = Math.max(0, num(c.ini, 0)), o0 = Math.max(0, num(c.off, 0)), d0 = Math.min(1e10, Math.max(0, num(c.dur, 0)));
      let ini = Math.round(i0 * k); const b = Math.round((i0 + d0) * k); let off = ini - Math.round((i0 - o0) * k);
      if (off < 0) { ini -= off; off = 0; }
      const dur = Math.min(b - ini, L - off);
      if (!(dur >= 1) || ini < 0) continue;
      r.push(ajustarFundidos({ id: typeof c.id === 'string' ? c.id.slice(0, 40) : id(), f: c.f, off, dur, ini, g: Math.min(12, Math.max(-30, num(c.g, 0))), fi: num(c.fi, 0) * k, fo: num(c.fo, 0) * k }));
    }
    // sin solapes: se respeta el orden; si algo se pisa (por redondeos), manda el segundo
    return colocar([], r);
  }
  const api = { id, fin, orden, entero, parte, vaciar, colocar, cortar, borrar, region, mover, desplazar, recortar, cambiar, extremos, seguidos, sinTocar, componer, revisar };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else window.Clips = api;
})();
