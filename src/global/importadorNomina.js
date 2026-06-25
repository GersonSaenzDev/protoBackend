// src/global/importadorNomina.js
// -------------------------------------------------------------------
// Construye el snapshot de capacidad de MANO DE OBRA (coleccion workforce en la
// base prototype) a partir de la nomina real en indusel.staffs.
//
// Que hace:
//   1. Lee staffs ACTIVOS del area PRODUCCION desde la base 'indusel'.
//   2. Cuenta, por departamento, el personal de cargo OPERATIVO (headcount = capacidad
//      de M.O.) ademas del total asignado, el desglose por turno y por cargo.
//   3. Mapea cada departamento al nodo de produccion (warehouseCode) via DEPT_TO_NODE.
//   4. Hace upsert en prototype.workforce (un doc por nodo).
//
// Uso:   NODE_ENV=dev node src/global/importadorNomina.js
//        STAFF_MONGO_URL=mongodb://host/indusel NODE_ENV=dev node src/global/importadorNomina.js
//
// Ajusta el mapeo DEPT_TO_NODE / NODE_NAMES si cambian los departamentos de RH.
// -------------------------------------------------------------------
const mongoose = require('mongoose');
const env = require('../utils/config');
const workforce = require('../process/model/workforce');
const { getDateTimeCO } = require('../utils/dateTime');

// Base de nomina (RH/biometria). Por defecto, misma instancia que prototype pero db 'indusel'.
const STAFF_URL = process.env.STAFF_MONGO_URL || env.MONGO_URL.replace(/\/[^/]*$/, '/indusel');

const norm = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');

// Departamento de staffAssignment.departament  ->  nodo(s) de produccion (warehouseCode).
// Un departamento puede alimentar varios nodos (p.ej. FUNDICION -> FA/FL); en ese caso
// el headcount se reparte y los docs quedan marcados como 'shared'.
const DEPT_TO_NODE = {
    'ENSAMBLE APARTAMENTO': ['EA'],
    'ACABADOS ESMALTE': ['AE'],
    'ESMALTE': ['AE'],
    'HIDRAULICAS': ['PH'],
    'ENSAMBLE SOBREMESA': ['ES'],
    'ENSAMBLE SOBREMESAS': ['ES'],
    'SUB-ENSAMBLES': ['SE'],
    'SUB-ENSAMBLE': ['SE'],
    'SUB ENSAMBLE': ['SE'],
    'SUBENSAMBLE': ['SE'],
    'ENSAMBLE': ['SE'],
    'ACABADOS PINTURA': ['AP'],
    'ARSOL': ['AR'],
    'PARRILLAS': ['WP'],
    'TROQUELADORAS': ['PT'],
    'VIDRIOS': ['WV'],
    'MECANIZADO VALVULAS': ['MS'],
    'CONJUNTOS ELECTRICOS': ['CE'],
    'CORTE': ['CR'],
    'RESISTENCIAS': ['RS'],
    'MECANIZADO VARIOS': ['MV'],
    'MECANICA': ['MV'],                 // (revisar) mecanica general -> mecanizados varios
    'DOBLADORAS': ['PD'],
    'PULIMENTO CROMADO': ['CP'],
    'INYECCION': ['WI'],
    'OXYPLAST': ['OX'],
    'TUB-COND-CUAL': ['WT'],            // (revisar) -> TUBERIAS WEST
    'MADERAS': ['HU'],                  // (revisar) -> HUACALES
    'FUNDICION': ['FA', 'FL'],          // (revisar) reparte entre FUNDICION ALUMINIO y LATON
};

// Nombre canonico del nodo (tomado del BOM/productStructure).
const NODE_NAMES = {
    EA: 'ENSAMBLE APARTAMENTO', AE: 'ACABADOS ESMALTE', PH: 'PRENSAS HIDRAULICAS',
    ES: 'ENSAMBLE SOBREMESAS', SE: 'SUB-ENSAMBLES', AP: 'ACABADOS PINTURA', AR: 'ARSOL',
    WP: 'WEST PARRILLAS', PT: 'PRENSAS TROQUELADORAS', WV: 'VIDRIOS WEST',
    MS: 'MECANIZADOS VALVULAS ESTANDAR', CE: 'CONJUNTOS ELECTRICOS', CR: 'CORTE',
    RS: 'RESISTENCIAS', MV: 'MECANIZADOS VARIOS', PD: 'PRENSAS DOBLADORAS',
    CP: 'PULIMENTO CROMADO', WI: 'WEST INYECCION', OX: 'OXYPLAST', WT: 'TUBERIAS WEST',
    HU: 'HUACALES', FA: 'FUNDICION ALUMINIO', FL: 'FUNDICION LATON',
};

// Palabras clave de cargos OPERATIVOS (M.O. directa). Excluye supervision/jefatura/
// ingenieria/costos/logistica al no estar en la lista.
const OPERATIVE_KEYWORDS = [
    'OPERARIO', 'HERRAMENTADOR', 'MATRICERO', 'SOLDAD', 'SOLADAD', 'ARMADOR',
    'TORNERO', 'FRESADOR', 'REPARADOR', 'PINTOR', 'INYECTOR', 'FORJADOR',
    'PULID', 'AYUDANTE', 'ENSAMBLAD',
];
const isOperative = (position) => {
    const p = norm(position);
    return OPERATIVE_KEYWORDS.some((k) => p.includes(k));
};

// Reparto entero de un total en k partes (el resto va a las primeras).
const splitInt = (total, k, i) => Math.floor(total / k) + (i < (total % k) ? 1 : 0);
// Reparto de un objeto {clave:conteo} en la parte i de k.
const splitMap = (obj, k, i) => {
    const out = {};
    for (const [key, val] of Object.entries(obj || {})) {
        const v = splitInt(Number(val) || 0, k, i);
        if (v > 0) out[key] = v;
    }
    return out;
};

const run = async () => {
    const dateCreate = getDateTimeCO();

    console.log('Conectando a prototype:', env.MONGO_URL);
    await mongoose.connect(env.MONGO_URL);
    console.log('Conectando a nomina (staffs):', STAFF_URL);
    const staffConn = await mongoose.createConnection(STAFF_URL).asPromise();
    const staffs = staffConn.collection('staffs');

    // Solo personal ACTIVO del area de PRODUCCION.
    const cursor = staffs.find(
        { CurrentEmployeeStatus: 'Activo', 'staffAssignment.area': 'PRODUCCION' },
        { projection: { 'staffAssignment.departament': 1, 'staffAssignment.workShift': 1, 'staffAssignment.position': 1 } },
    );

    // Acumula por departamento (la unidad que mapea a nodo).
    const byDept = {};   // dept -> { total, operative, byShift{}, byPosition{} }
    let totalDocs = 0;
    for await (const doc of cursor) {
        totalDocs++;
        const a = doc.staffAssignment || {};
        const dept = norm(a.departament) || 'SIN_ASIGNACION';
        const shift = String(a.workShift || 'Sin turno').trim() || 'Sin turno';
        const pos = norm(a.position) || 'SIN CARGO';

        if (!byDept[dept]) byDept[dept] = { total: 0, operative: 0, byShift: {}, byPosition: {} };
        const d = byDept[dept];
        d.total += 1;
        if (isOperative(pos)) {
            d.operative += 1;
            d.byShift[shift] = (d.byShift[shift] || 0) + 1;
            d.byPosition[pos] = (d.byPosition[pos] || 0) + 1;
        }
    }

    // Expande departamento -> nodo(s) y AGREGA por nodo (varios departamentos pueden
    // alimentar el mismo nodo: p.ej. MECANIZADO VARIOS + MECANICA -> MV; hay que sumar,
    // no sobreescribir). Cuando un depto alimenta varios nodos, su headcount se reparte.
    const byNode = {};   // warehouseCode -> doc acumulado
    const unmapped = {};
    const addMap = (dst, src) => { for (const [k, v] of Object.entries(src)) dst[k] = (dst[k] || 0) + v; };

    for (const [dept, d] of Object.entries(byDept)) {
        const nodes = DEPT_TO_NODE[dept];
        if (!nodes) { unmapped[dept] = d.total; continue; }
        const k = nodes.length;
        nodes.forEach((code, i) => {
            if (!byNode[code]) {
                byNode[code] = {
                    warehouseCode: code,
                    warehouseName: NODE_NAMES[code] || '',
                    area: 'PRODUCCION',
                    departments: [],
                    headcount: 0,
                    totalAssigned: 0,
                    byShift: {},
                    byPosition: {},
                    shared: false,
                    sharedWith: [],
                };
            }
            const node = byNode[code];
            if (!node.departments.includes(dept)) node.departments.push(dept);
            node.headcount += splitInt(d.operative, k, i);
            node.totalAssigned += splitInt(d.total, k, i);
            addMap(node.byShift, splitMap(d.byShift, k, i));
            addMap(node.byPosition, splitMap(d.byPosition, k, i));
            if (k > 1) {
                node.shared = true;
                for (const c of nodes) if (c !== code && !node.sharedWith.includes(c)) node.sharedWith.push(c);
            }
        });
    }
    const docs = Object.values(byNode);

    await staffConn.close();

    if (docs.length === 0) {
        console.log('No se generaron nodos de mano de obra. Revisa DEPT_TO_NODE.');
        await mongoose.disconnect();
        return;
    }

    // Upsert por warehouseCode.
    const ops = docs.map((d) => ({
        updateOne: {
            filter: { warehouseCode: d.warehouseCode },
            update: { $set: { ...d, status: 'active', dateUpdate: dateCreate }, $setOnInsert: { dateCreate } },
            upsert: true,
        },
    }));
    const result = await workforce.bulkWrite(ops, { ordered: false });

    const totalHead = docs.reduce((s, d) => s + d.headcount, 0);
    console.log('\n-------------------------------------------------');
    console.log(`Staffs PRODUCCION Activos leidos: ${totalDocs}`);
    console.log(`Nodos de M.O. generados: ${docs.length} | nuevos: ${result.upsertedCount} | actualizados: ${result.modifiedCount}`);
    console.log(`Headcount operativo total mapeado: ${totalHead}`);
    console.log('\nPor nodo (warehouseCode: headcount operativo):');
    for (const d of [...docs].sort((a, b) => b.headcount - a.headcount)) {
        console.log(`  ${d.warehouseCode}\t${d.headcount}\t${d.warehouseName}${d.shared ? ' (compartido)' : ''}`);
    }
    if (Object.keys(unmapped).length) {
        console.log('\nDepartamentos SIN mapeo a nodo (no cargados; revisar DEPT_TO_NODE):');
        for (const [dept, n] of Object.entries(unmapped).sort((a, b) => b[1] - a[1])) {
            console.log(`  ${n}\t[${dept}]`);
        }
    }

    await mongoose.disconnect();
    console.log('\nDesconectado. Proceso terminado.');
};

run().catch(async (err) => {
    console.error('Fallo critico del importador de nomina:', err);
    try { await mongoose.disconnect(); } catch (_) { /* noop */ }
    process.exit(1);
});
