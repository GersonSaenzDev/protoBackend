// src/process/helpers/scheduling.js
// -------------------------------------------------------------------
// Agendado hacia atras (backward scheduling) a nivel de area/nodo.
//
// Dado el dia D (fecha objetivo de finalizacion), calcula cuando debe iniciar
// y terminar cada area para que todo converja a tiempo en ensamble. Las areas
// sin relacion de precedencia quedan solapadas en el tiempo => produccion paralela.
//
// Cada area se trata como un bloque de duracion = busyTime (tiempo de lote del
// nodo, ya considerando capacidad de maquinas). Se hace un CPM hacia atras sobre
// el grafo de areas (derivado de las aristas BO -> nextNode del BOM):
//
//     tail(area)   = busyTime(area) + max( tail(sucesores) )
//     spanHours    = max( tail )                      (cadena critica de areas)
//     finishOffset = tail - busyTime                  (horas antes de D que el area termina)
//     startOffset  = tail                             (horas antes de D que el area inicia)
// -------------------------------------------------------------------
const { parseDateTime, formatDateTime, subtractWorkingHours, resolveCalendar } = require('../../utils/dateTime');
const { PHASES, phaseOf, effectivePrereqs } = require('./productionAreas');

/** Grafo de areas: arista a -> b si alguna linea de la bodega a entrega a la bodega b. */
const buildAreaGraph = (bom = []) => {
    const succ = {};
    const areas = new Set();
    for (const l of bom) {
        const a = l.warehouseCode;
        if (!a) continue;
        areas.add(a);
        const b = l.nextNode;
        if (b && b !== a) {
            if (!succ[a]) succ[a] = new Set();
            succ[a].add(b);
            areas.add(b);
        }
    }
    return { areas: [...areas], succ };
};

/**
 * "drenaje" aguas abajo de un area: tiempo (en tiempos de CICLO, no de lote) desde
 * que el area termina su parte hasta que el producto queda listo. Avanza al ritmo
 * del frente de flujo (pipeline), no del lote completo, para ser consistente con el
 * makespan. Rompe ciclos ignorando aristas hacia atras.
 *
 * @param {string[]} areas
 * @param {object} succ - mapa area -> Set(sucesores)
 * @param {object} cyc  - mapa area -> tiempo de ciclo por unidad
 */
const computeDownstream = (areas, succ, cyc) => {
    const drain = {};
    const onStack = {};
    const dfs = (a) => {
        if (drain[a] !== undefined) return drain[a];
        onStack[a] = true;
        let best = 0;
        for (const b of (succ[a] || [])) {
            if (onStack[b]) continue;
            best = Math.max(best, dfs(b) + (cyc[b] || 0));
        }
        onStack[a] = false;
        drain[a] = best;
        return best;
    };
    for (const a of areas) dfs(a);
    return drain;
};

/**
 * Calcula el agendado hacia atras de una orden.
 *
 * @param {Array} bom - lineas del BOM (con warehouseCode, nextNode).
 * @param {object} makespan - resultado de estimateMakespan (usa nodes[].busyTime).
 * @param {object} opts - { dueDate:'DD/MM/YYYY HH:MM', calendar:{hoursPerDay,dayStartHour,workDays} }
 * @returns {object}
 */
const backwardSchedule = (bom, makespan, opts = {}) => {
    const dueDateStr = opts.dueDate;
    if (!dueDateStr) return null;
    const dueDate = parseDateTime(dueDateStr);
    const calendar = opts.calendar || {};

    // Por area: busyTime (horas de lote = ancho de su ventana) y cycleTime (ritmo del flujo).
    const dur = {};
    const cyc = {};
    const info = {};
    for (const n of (makespan.nodes || [])) {
        dur[n.warehouseCode] = n.busyTime;
        cyc[n.warehouseCode] = n.cycleTime;
        info[n.warehouseCode] = n;
    }

    const { areas, succ } = buildAreaGraph(bom);
    // Asegura que toda area con carga este considerada aunque no tenga aristas.
    for (const code of Object.keys(dur)) if (!areas.includes(code)) areas.push(code);

    // Drenaje aguas abajo (en tiempos de ciclo) + ancho de ventana = busyTime del area.
    const drain = computeDownstream(areas, succ, cyc);
    let spanHours = 0;
    let chainStart = null;
    for (const a of areas) {
        const startOffset = drain[a] + (dur[a] || 0);
        if (startOffset > spanHours) { spanHours = startOffset; chainStart = a; }
    }

    // Cadena que marca el ritmo: desde el inicio siguiendo el sucesor que mas drena.
    const criticalChain = [];
    const criticalSet = new Set();
    let cur = chainStart;
    while (cur && !criticalSet.has(cur)) {  // criticalSet tambien corta ciclos en la traza
        criticalChain.push(cur);
        criticalSet.add(cur);
        let next = null;
        let best = -1;
        for (const b of (succ[cur] || [])) {
            const val = (drain[b] || 0) + (cyc[b] || 0);
            if (!criticalSet.has(b) && val > best) { best = val; next = b; }
        }
        cur = next;
    }

    // Ventana [inicio, fin] de cada area por offset hacia atras desde el dia D.
    const areasSchedule = areas
        .filter((a) => dur[a] !== undefined)
        .map((a) => {
            const busyTime = dur[a] || 0;
            const finishOffset = drain[a];             // horas (de ciclo) antes de D que termina de alimentar
            const startOffset = drain[a] + busyTime;   // horas antes de D que arranca
            const start = subtractWorkingHours(dueDate, startOffset, calendar);
            const finish = subtractWorkingHours(dueDate, finishOffset, calendar);
            const nd = info[a] || {};
            return {
                warehouseCode: a,
                warehouseName: nd.warehouseName || '',
                capacity: nd.capacity || 1,
                busyTime: Number(busyTime.toFixed(4)),
                startOffsetHours: Number(startOffset.toFixed(4)),
                finishOffsetHours: Number(finishOffset.toFixed(4)),
                start: formatDateTime(start),
                finish: formatDateTime(finish),
                critical: criticalSet.has(a),
            };
        })
        .sort((x, y) => y.startOffsetHours - x.startOffsetHours); // el que arranca antes, primero

    const startDateTime = subtractWorkingHours(dueDate, spanHours, calendar);
    const resolved = resolveCalendar(calendar);

    return {
        dueDate: dueDateStr,
        startDateTime: formatDateTime(startDateTime),
        spanHours: Number(spanHours.toFixed(4)),
        spanDays: resolved.hoursPerDay > 0 ? Number((spanHours / resolved.hoursPerDay).toFixed(2)) : null,
        calendar: resolved,
        criticalChain,
        areas: areasSchedule,
    };
};

/**
 * Agendado hacia atras por MACRO-FASE (Crudo -> Acabados -> Subensamble -> Ensamble),
 * respetando precedencia: una fase no arranca hasta que TODAS sus fases prerequisito
 * terminan. Es el modelo que pidio el cliente: Subensamble solo trabaja cuando las areas
 * que lo alimentan ya entregaron, asi que queda al final, despues de sus alimentadoras.
 *
 * Modelo por lotes a nivel de fase:
 *   - dur(fase)            = max( busyTime de sus areas )   (areas en paralelo dentro de la fase)
 *   - finishOffset(fase)   = max( startOffset de las fases que dependen de ella )  (hrs antes de D)
 *   - startOffset(fase)    = finishOffset(fase) + dur(fase)
 *   - spanHours            = max( startOffset )             (cadena de fases mas larga)
 * Cada area se alinea a la derecha dentro de su fase: termina en el borde de la fase y
 * arranca su propio busyTime antes (las areas con menos carga tienen holgura).
 *
 * @param {object} makespan - resultado de estimateMakespan (usa nodes[].busyTime / cycleTime).
 * @param {object} opts - { dueDate:'DD/MM/YYYY HH:MM', calendar }
 * @returns {object|null}
 */
const phaseBackwardSchedule = (makespan, opts = {}) => {
    const dueDateStr = opts.dueDate || null;
    // Sin fecha objetivo igual calculamos offsets/span (las fechas quedan null).
    const dueDate = dueDateStr ? parseDateTime(dueDateStr) : null;
    const calendar = opts.calendar || {};
    const toDate = (offset) => (dueDate ? formatDateTime(subtractWorkingHours(dueDate, offset, calendar)) : null);

    // 1) Agrupar areas por fase.
    const nodes = makespan.nodes || [];
    const phaseAreas = {};   // phaseKey -> [node, ...]
    for (const n of nodes) {
        const ph = phaseOf(n.warehouseCode);
        if (!phaseAreas[ph]) phaseAreas[ph] = [];
        phaseAreas[ph].push(n);
    }
    const present = new Set(Object.keys(phaseAreas));
    if (present.size === 0) return null;

    // dur(fase) = max busyTime de sus areas (corren en paralelo dentro de la fase).
    const dur = {};
    for (const ph of present) dur[ph] = phaseAreas[ph].reduce((mx, n) => Math.max(mx, n.busyTime || 0), 0);

    // 2) Grafo de sucesores entre fases presentes (saltando fases ausentes).
    const succ = {};
    for (const ph of present) succ[ph] = new Set();
    for (const q of present) {
        for (const ep of effectivePrereqs(q, present)) {
            if (succ[ep]) succ[ep].add(q);  // ep debe terminar antes de que q arranque
        }
    }

    // 3) Pase hacia atras: procesar fases de etapa mayor a menor (sucesores primero).
    const ordered = [...present].sort((a, b) => (PHASES[b]?.stage || 0) - (PHASES[a]?.stage || 0));
    const finishOffset = {};
    const startOffset = {};
    for (const ph of ordered) {
        let fo = 0;
        for (const s of succ[ph]) fo = Math.max(fo, startOffset[s] || 0);
        finishOffset[ph] = fo;
        startOffset[ph] = fo + (dur[ph] || 0);
    }

    const spanHours = Math.max(0, ...Object.values(startOffset));

    // 4) Construir salida por fase y por area (alineadas a la derecha dentro de la fase).
    const phases = ordered
        .slice()
        .sort((a, b) => startOffset[b] - startOffset[a]) // la que arranca antes, primero
        .map((ph) => {
            const meta = PHASES[ph] || { label: ph, stage: 9 };
            const areas = phaseAreas[ph]
                .map((n) => {
                    const busy = n.busyTime || 0;
                    const aStartOffset = finishOffset[ph] + busy;
                    return {
                        warehouseCode: n.warehouseCode,
                        warehouseName: n.warehouseName || '',
                        phase: ph,
                        capacity: n.capacity || 1,
                        busyTime: Number(busy.toFixed(4)),
                        startOffsetHours: Number(aStartOffset.toFixed(4)),
                        finishOffsetHours: Number(finishOffset[ph].toFixed(4)),
                        start: toDate(aStartOffset),
                        finish: toDate(finishOffset[ph]),
                    };
                })
                .sort((x, y) => y.startOffsetHours - x.startOffsetHours);

            return {
                phase: ph,
                label: meta.label,
                stage: meta.stage,
                durationHours: Number((dur[ph] || 0).toFixed(4)),
                startOffsetHours: Number(startOffset[ph].toFixed(4)),
                finishOffsetHours: Number(finishOffset[ph].toFixed(4)),
                start: toDate(startOffset[ph]),
                finish: toDate(finishOffset[ph]),
                areas,
            };
        });

    // Lista plana de areas (todas las fases) para tablas/gantt.
    const areas = [];
    for (const p of phases) for (const a of p.areas) areas.push(a);
    areas.sort((x, y) => y.startOffsetHours - x.startOffsetHours);

    const resolved = resolveCalendar(calendar);

    return {
        model: 'phase-precedence',
        dueDate: dueDateStr,
        startDateTime: toDate(spanHours),
        spanHours: Number(spanHours.toFixed(4)),
        spanDays: resolved.hoursPerDay > 0 ? Number((spanHours / resolved.hoursPerDay).toFixed(2)) : null,
        calendar: resolved,
        phases,
        areas,
    };
};

module.exports = { backwardSchedule, phaseBackwardSchedule, buildAreaGraph, computeDownstream };
