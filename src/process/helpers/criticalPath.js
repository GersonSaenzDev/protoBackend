// src/process/helpers/criticalPath.js
// -------------------------------------------------------------------
// Metodo de la Ruta Critica (CPM) sobre el arbol BOM de una referencia.
//
// Modelo: cada linea del BOM es una operacion con duracion = standardTime
// (Tiempo MO, ya expresado por 1 unidad de producto final). Una operacion
// "padre" (ensamble) no puede iniciar hasta que TODOS sus hijos (las piezas
// que convergen en ella) hayan terminado:
//
//     finish(nodo) = duracion(nodo) + max( finish(hijos) )
//     T_total      = finish(raiz)               (la operacion de nivel mas bajo)
//
// La ruta critica es la cadena de operaciones que determina ese maximo.
// Como escalar todas las duraciones por Q no cambia cual es la cadena mas
// larga, la ruta critica es la misma para cualquier cantidad; el tiempo total
// del lote es simplemente  unitTime * Q  (flujo por lote, sin solापe/pipeline).
// -------------------------------------------------------------------

/**
 * Reconstruye, para una lista de lineas BOM ordenadas por 'position', el indice
 * del padre y los hijos de cada nodo usando la logica de pila por nivel.
 * @param {Array} lines
 * @returns {{parent:number[], children:number[][]}}
 */
const buildTree = (lines) => {
    const n = lines.length;
    const parent = new Array(n).fill(-1);
    const children = Array.from({ length: n }, () => []);
    const stack = []; // indices de lineas

    for (let i = 0; i < n; i++) {
        const level = lines[i].level;
        while (stack.length && lines[stack[stack.length - 1]].level >= level) stack.pop();
        if (stack.length) {
            const p = stack[stack.length - 1];
            parent[i] = p;
            children[p].push(i);
        }
        stack.push(i);
    }
    return { parent, children };
};

/**
 * Calcula la ruta critica (CPM) de una estructura BOM.
 *
 * @param {Array} bom - lineas del BOM (con level, position, standardTime, warehouseCode...)
 * @param {object} [opts]
 * @param {number} [opts.quantity=1] - Q de la orden; escala el tiempo total del lote.
 * @returns {{
 *   unitTime:number, quantity:number, totalTime:number, operationsCount:number,
 *   path:Array, nodeLoad:Array
 * }}
 */
const computeCriticalPath = (bom = [], opts = {}) => {
    const quantity = Number(opts.quantity) > 0 ? Number(opts.quantity) : 1;

    const lines = [...bom].sort((a, b) => (a.position || 0) - (b.position || 0));
    const n = lines.length;

    if (n === 0) {
        return { unitTime: 0, quantity, totalTime: 0, operationsCount: 0, path: [], nodeLoad: [] };
    }

    const { parent, children } = buildTree(lines);
    const dur = lines.map((l) => Number(l.standardTime) || 0);

    // finish[i] = dur[i] + max(finish de hijos). Se procesa de mayor a menor nivel
    // (los hijos, mas profundos, primero) para que ya esten calculados.
    const finish = new Array(n).fill(0);
    const bestChild = new Array(n).fill(-1);
    const order = [...new Array(n).keys()].sort((a, b) => lines[b].level - lines[a].level);

    for (const i of order) {
        let maxChild = 0;
        let bc = -1;
        for (const c of children[i]) {
            if (finish[c] > maxChild) { maxChild = finish[c]; bc = c; }
        }
        finish[i] = dur[i] + maxChild;
        bestChild[i] = bc;
    }

    // Raiz critica = rama (nodo sin padre) con mayor finish. El BOM es un bosque:
    // muchas ramas de nivel 1 se fabrican en paralelo y convergen en ensamble, asi que
    // T_total = la rama mas larga (la convergencia se asume como merge de duracion 0).
    let root = -1;
    let tmax = -1;
    let branches = 0;
    for (let i = 0; i < n; i++) {
        if (parent[i] === -1) {
            branches += 1;
            if (finish[i] > tmax) { tmax = finish[i]; root = i; }
        }
    }

    // Trazar la ruta critica: raiz -> hijo critico -> ... -> hoja.
    const pathIdx = [];
    let cur = root;
    while (cur !== -1) { pathIdx.push(cur); cur = bestChild[cur]; }
    pathIdx.reverse(); // cronologico: la operacion mas profunda (hoja) primero

    const unitTime = root === -1 ? 0 : finish[root];

    const path = pathIdx.map((i) => {
        const l = lines[i];
        return {
            position: l.position,
            level: l.level,
            warehouseCode: l.warehouseCode,
            warehouseName: l.warehouseName,
            partCode: l.productCode,
            name: l.name,
            standardTime: dur[i],
            cumulativeUnitTime: Number(finish[i].toFixed(6)), // tiempo acumulado desde el inicio hasta terminar esta op
        };
    });

    // Carga de tiempo por nodo (bodega): suma de standardTime de sus operaciones.
    const loadMap = {};
    for (let i = 0; i < n; i++) {
        const code = lines[i].warehouseCode || 'SIN_NODO';
        if (!loadMap[code]) {
            loadMap[code] = { warehouseCode: code, warehouseName: lines[i].warehouseName || '', unitTime: 0, operations: 0 };
        }
        loadMap[code].unitTime += dur[i];
        loadMap[code].operations += 1;
    }
    const nodeLoad = Object.values(loadMap)
        .map((nd) => ({
            ...nd,
            unitTime: Number(nd.unitTime.toFixed(6)),
            totalTime: Number((nd.unitTime * quantity).toFixed(4)),
        }))
        .sort((a, b) => b.unitTime - a.unitTime);

    return {
        unitTime: Number(unitTime.toFixed(6)),
        quantity,
        totalTime: Number((unitTime * quantity).toFixed(4)),
        operationsCount: n,
        branches,
        path,
        nodeLoad,
    };
};

/**
 * Estima el makespan (tiempo real para terminar el lote) con recursos finitos,
 * combinando la ruta critica y la carga por nodo mediante el modelo de linea/pipeline:
 *
 *     makespan = T_fill + (Q - 1) * C_max
 *
 *   T_fill = ruta critica por unidad (la primera estufa recorriendo la cadena mas larga).
 *   C_max  = tiempo de ciclo del cuello de botella = max_nodo( carga_unit / capacidad ).
 *
 * La capacidad de un nodo es su numero de maquinas/estaciones en paralelo (default 1).
 * El scrap S infla los tiempos por unidad en factor 1/(1-S) (se procesan mas piezas).
 *
 * @param {object} cpm - resultado de computeCriticalPath (usa unitTime y nodeLoad).
 * @param {object} [opts] - { quantity, scrap, capacities:{[BO]:n}, hoursPerDay }
 * @returns {object}
 */
const estimateMakespan = (cpm, opts = {}) => {
    const quantity = Number(opts.quantity) > 0 ? Number(opts.quantity) : (cpm.quantity || 1);
    const scrap = Number(opts.scrap) || 0;
    const scrapFactor = scrap > 0 && scrap < 1 ? 1 / (1 - scrap) : 1;
    const capacities = opts.capacities || {};
    const availability = opts.availability || {};   // A_k: disponibilidad por paradas/mantenimiento (0..1)
    const qualityRate = opts.qualityRate || {};     // tasa de rechazo de Calidad por nodo (0..1)
    const hoursPerDay = Number(opts.hoursPerDay) > 0 ? Number(opts.hoursPerDay) : null;

    // Tiempo de ciclo por unidad de cada nodo, en dos versiones:
    //   nominal  = solo scrap de proceso y capacidad de maquinas.
    //   ajustado = ademas calidad (mas piezas) y disponibilidad (menos tiempo util).
    const nodes = (cpm.nodeLoad || []).map((n) => {
        const code = n.warehouseCode;
        const capacity = Number(capacities[code]) > 0 ? Number(capacities[code]) : 1;
        let av = Number(availability[code]);
        if (!(av > 0 && av <= 1)) av = 1;
        let qr = Number(qualityRate[code]);
        if (!(qr >= 0 && qr < 1)) qr = 0;
        const qualityFactor = qr > 0 ? 1 / (1 - qr) : 1;

        const baseLoad = n.unitTime * scrapFactor;            // piezas por scrap de proceso
        const unitLoad = baseLoad * qualityFactor;            // + reposicion por rechazos de Calidad
        const nominalCycle = baseLoad / capacity;             // sin calidad ni paradas
        const cycleTime = unitLoad / (capacity * av);         // con calidad y disponibilidad
        return {
            warehouseCode: code,
            warehouseName: n.warehouseName,
            operations: n.operations,
            capacity,
            availability: av,
            qualityRate: qr,
            unitLoad: Number(unitLoad.toFixed(6)),
            nominalCycleTime: Number(nominalCycle.toFixed(6)),
            cycleTime: Number(cycleTime.toFixed(6)),          // C_k ajustado
        };
    });

    // Cuello de botella (ajustado) y nominal.
    let bottleneck = null;
    let nominalCMax = 0;
    for (const nd of nodes) {
        if (!bottleneck || nd.cycleTime > bottleneck.cycleTime) bottleneck = nd;
        if (nd.nominalCycleTime > nominalCMax) nominalCMax = nd.nominalCycleTime;
    }
    const cMax = bottleneck ? bottleneck.cycleTime : 0;
    const fillTime = Number((cpm.unitTime * scrapFactor).toFixed(6));
    const makespan = Number((fillTime + Math.max(0, quantity - 1) * cMax).toFixed(4));
    const nominalMakespan = Number((fillTime + Math.max(0, quantity - 1) * nominalCMax).toFixed(4));
    const delayHours = Number((makespan - nominalMakespan).toFixed(4));

    // Tabla por nodo: tiempo ocupado en el lote y utilizacion respecto al makespan.
    const nodeTable = nodes
        .map((nd) => ({
            ...nd,
            busyTime: Number((nd.cycleTime * quantity).toFixed(4)),
            utilization: makespan > 0 ? Number(((nd.cycleTime * quantity / makespan) * 100).toFixed(1)) : 0,
        }))
        .sort((a, b) => b.cycleTime - a.cycleTime);

    const result = {
        quantity,
        scrap,
        scrapFactor: Number(scrapFactor.toFixed(4)),
        criticalPathUnit: cpm.unitTime,
        fillTime,                                   // T_fill
        bottleneckNode: bottleneck ? bottleneck.warehouseCode : null,
        bottleneckName: bottleneck ? bottleneck.warehouseName : '',
        cycleTime: cMax,                            // C_max ajustado
        throughputPerTimeUnit: cMax > 0 ? Number((1 / cMax).toFixed(4)) : null,
        makespan,                                   // con calidad + paradas
        nominalMakespan,                            // sin calidad ni paradas
        delayHours,                                 // atraso atribuible a calidad + paradas
        nodes: nodeTable,
    };
    if (hoursPerDay) {
        result.hoursPerDay = hoursPerDay;
        result.makespanDays = Number((makespan / hoursPerDay).toFixed(2));
        result.nominalMakespanDays = Number((nominalMakespan / hoursPerDay).toFixed(2));
        result.delayDays = Number((delayHours / hoursPerDay).toFixed(2));
    }
    return result;
};

module.exports = { computeCriticalPath, estimateMakespan, buildTree };
