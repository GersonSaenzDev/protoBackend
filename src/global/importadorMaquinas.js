// src/global/importadorMaquinas.js
// -------------------------------------------------------------------
// Importa el catalogo de maquinaria desde los Excel en src/assets/maq a la
// coleccion machines. Cada hoja trae columnas: N° MAQUINA | AREA.
// El AREA del Excel se mapea al nodo del BOM (centerCode = BO, centerName = bodega)
// mediante AREA_MAP. Cuando se agreguen mas archivos (otras areas), basta con
// sumar entradas a AREA_MAP.
//
// Uso:  NODE_ENV=dev node src/global/importadorMaquinas.js
// -------------------------------------------------------------------
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const env = require('../utils/config');
const machine = require('../process/model/machine');
const { getDateTimeCO } = require('../utils/dateTime');

const MAQ_DIR = path.resolve(__dirname, '../assets/maq');

// AREA del Excel de maquinaria  ->  nodo del BOM (codigo de bodega + nombre).
// Extender aqui al cargar mas archivos de otras areas.
const AREA_MAP = {
    'TROQUELADORAS': { centerCode: 'PT', centerName: 'PRENSAS TROQUELADORAS' },
    'HIDRAULICAS': { centerCode: 'PH', centerName: 'PRENSAS HIDRAULICAS' },
    'DOBLADORAS': { centerCode: 'PD', centerName: 'PRENSAS DOBLADORAS' },
    'LASER': { centerCode: 'LS', centerName: 'LASER' },
};

const cellText = (cell) => {
    const v = cell ? cell.value : null;
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') {
        if ('result' in v) return v.result == null ? '' : String(v.result);
        if ('text' in v) return String(v.text);
        if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
        return '';
    }
    return String(v);
};

/**
 * Parsea una hoja de maquinaria -> arreglo de docs de maquina.
 * Columnas (1-based): B(2)=N° MAQUINA, C(3)=AREA.
 */
const parseMachineSheet = (ws, unmappedAreas) => {
    const docs = [];
    ws.eachRow((row) => {
        const num = cellText(row.getCell(2)).trim();
        const areaRaw = cellText(row.getCell(3)).trim();
        // Linea valida: numero de maquina numerico y area no vacia.
        if (!num || !/^\d+/.test(num) || !areaRaw) return;

        const key = areaRaw.toUpperCase();
        const map = AREA_MAP[key];
        if (!map) { unmappedAreas.add(areaRaw); }

        const centerCode = map ? map.centerCode : key.slice(0, 3);
        const centerName = map ? map.centerName : areaRaw;

        docs.push({
            machineCode: `${centerCode}-${num}`,   // unico por area+numero
            machineName: `Maquina ${num}`,
            centerCode,
            centerName,
            type: areaRaw,                          // area original del Excel
            capacity: 1,                            // una estacion por maquina (ajustable luego)
            status: true,
        });
    });
    return docs;
};

const run = async () => {
    const dateCreate = getDateTimeCO();
    console.log('Conectando a MongoDB...');
    await mongoose.connect(env.MONGO_URL);
    console.log('Conectado a', env.MONGO_URL);

    if (!fs.existsSync(MAQ_DIR)) {
        console.log('No existe la carpeta', MAQ_DIR);
        await mongoose.disconnect();
        return;
    }

    const files = fs.readdirSync(MAQ_DIR).filter((f) => /\.xlsx$/i.test(f) && !f.startsWith('~$'));
    const unmappedAreas = new Set();
    const all = [];

    for (const file of files) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(path.join(MAQ_DIR, file));
        console.log(`\n=== ${file} (${wb.worksheets.length} hojas) ===`);
        for (const ws of wb.worksheets) {
            const docs = parseMachineSheet(ws, unmappedAreas);
            console.log(`  hoja ${ws.name}: ${docs.length} maquinas`);
            all.push(...docs);
        }
    }

    if (all.length === 0) {
        console.log('No se encontraron maquinas para importar.');
        await mongoose.disconnect();
        return;
    }

    // Upsert por machineCode.
    const ops = all.map((d) => ({
        updateOne: {
            filter: { machineCode: d.machineCode },
            update: { $set: { ...d, dateUpdate: dateCreate }, $setOnInsert: { dateCreate } },
            upsert: true,
        },
    }));
    const result = await machine.bulkWrite(ops, { ordered: false });

    // Resumen por centro.
    const byCenter = {};
    for (const d of all) byCenter[d.centerCode] = (byCenter[d.centerCode] || 0) + 1;

    console.log('\n-------------------------------------------------');
    console.log(`Maquinas procesadas: ${all.length} | nuevas: ${result.upsertedCount} | actualizadas: ${result.modifiedCount}`);
    console.log('Por nodo (centerCode):', JSON.stringify(byCenter));
    if (unmappedAreas.size) {
        console.log('AREAS sin mapeo explicito en AREA_MAP (se uso fallback):', [...unmappedAreas].join(', '));
    }

    await mongoose.disconnect();
    console.log('Desconectado. Proceso terminado.');
};

run().catch(async (err) => {
    console.error('Fallo critico del importador de maquinas:', err);
    try { await mongoose.disconnect(); } catch (_) { /* noop */ }
    process.exit(1);
});
