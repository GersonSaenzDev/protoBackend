// src/global/importadorTiempos.js
// -------------------------------------------------------------------
// Importa "TIEMPOS DE PIEZAS.xlsx" a la coleccion pieceTimes.
// La hoja es plana (una fila = una tarea de un producto). Aqui se agrupan las
// filas por productCode -> un documento por producto con su arreglo de tareas.
//
// Uso:   NODE_ENV=dev node src/global/importadorTiempos.js
//        NODE_ENV=dev node src/global/importadorTiempos.js 0000-600121 0000-603721  (solo esos productos)
// -------------------------------------------------------------------
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const env = require('../utils/config');
const pieceTime = require('../process/model/pieceTime');

const FILE = path.resolve(__dirname, '../assets/TIEMPOS DE PIEZAS.xlsx');

// Indices de columna (1-based, como en row.getCell)
const COL = {
    INV: 1, NOM_INV: 2, BODEGA: 3, PRODUCTO: 4, NOMBRE_PRODUCTO: 5,
    NT: 6, NOMBRE_TAREA: 7, TIEMPO_H: 8, NH: 9, TIEMPO_M: 10,
    PGM: 11, NOMBRE_PGM: 12, PIEZAS_HORA: 13, F_CREACION: 14, TIPO: 15,
};

// -------------------------------------------------------------------
// Helpers de lectura de celdas (ExcelJS devuelve objetos para formulas/richText/fechas)
// -------------------------------------------------------------------
const cellRaw = (cell) => (cell ? cell.value : null);

const cellText = (cell) => {
    const v = cellRaw(cell);
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'object') {
        if ('result' in v) return v.result === null || v.result === undefined ? '' : String(v.result);
        if ('text' in v) return String(v.text);
        if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
        return '';
    }
    return String(v);
};

const cellNum = (cell) => {
    const t = cellText(cell).replace(',', '.').trim();
    const n = parseFloat(t);
    return isNaN(n) ? 0 : n;
};

const fmtDate = (d = new Date()) => {
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// Fecha de origen (col N): puede venir como Date o como texto ISO -> DD/MM/YYYY
const fmtSourceDate = (cell) => {
    const v = cellRaw(cell);
    let d = null;
    if (v instanceof Date) d = v;
    else {
        const t = cellText(cell).trim();
        if (t) { const parsed = new Date(t); if (!isNaN(parsed.getTime())) d = parsed; }
    }
    if (!d) return '';
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
};

// Tipo de inventario (col A): P->product, R->rawMaterial, T->finishedGood (Terminado), otro->other
const resolveInventoryType = (rawA) => {
    const c = (rawA || '').trim().charAt(0).toUpperCase();
    if (c === 'P') return 'product';
    if (c === 'R' || c === 'M') return 'rawMaterial';
    if (c === 'T') return 'finishedGood';
    return 'other';
};

// -------------------------------------------------------------------
// Parseo del libro -> Map productCode => documento agrupado
// -------------------------------------------------------------------
const parseWorkbook = (ws, onlyProducts) => {
    const byProduct = new Map();
    let position = 0;

    ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return; // encabezado

        const productCode = cellText(row.getCell(COL.PRODUCTO)).trim();
        const rawInventory = cellText(row.getCell(COL.INV)).trim();
        // Linea valida: trae producto e inventario. Descarta filas de ruido.
        if (!productCode || !rawInventory) return;
        if (onlyProducts.length && !onlyProducts.includes(productCode)) return;

        let doc = byProduct.get(productCode);
        if (!doc) {
            doc = {
                productCode,
                productName: cellText(row.getCell(COL.NOMBRE_PRODUCTO)).trim(),
                inventoryType: resolveInventoryType(rawInventory),
                rawInventory,
                inventoryName: cellText(row.getCell(COL.NOM_INV)).trim(),
                warehouseCode: cellText(row.getCell(COL.BODEGA)).trim().toUpperCase(),
                tasks: [],
            };
            byProduct.set(productCode, doc);
        }

        doc.tasks.push({
            position: position++,
            taskNumber: cellNum(row.getCell(COL.NT)),
            taskName: cellText(row.getCell(COL.NOMBRE_TAREA)).trim(),
            timeH: cellNum(row.getCell(COL.TIEMPO_H)),
            nh: cellNum(row.getCell(COL.NH)),
            timeM: cellNum(row.getCell(COL.TIEMPO_M)),
            piecesPerHour: cellNum(row.getCell(COL.PIEZAS_HORA)),
            timeType: cellText(row.getCell(COL.TIPO)).trim().toUpperCase(),
            stationCode: cellText(row.getCell(COL.PGM)).trim(),
            stationName: cellText(row.getCell(COL.NOMBRE_PGM)).trim(),
            sourceDate: fmtSourceDate(row.getCell(COL.F_CREACION)),
        });
    });

    // Ordena tareas por NT y calcula derivados.
    for (const doc of byProduct.values()) {
        doc.tasks.sort((a, b) => a.taskNumber - b.taskNumber || a.position - b.position);
        doc.taskCount = doc.tasks.length;
        doc.totalTimeH = +doc.tasks.reduce((s, t) => s + (t.timeH || 0), 0).toFixed(6);
        doc.totalTimeM = +doc.tasks.reduce((s, t) => s + (t.timeM || 0), 0).toFixed(6);
    }

    return byProduct;
};

// Lee el Excel y devuelve el arreglo de documentos agrupados por producto.
// Reutilizable por el cargador via API (cargaTiemposApi.js).
const parseTiemposFile = async (onlyProducts = []) => {
    if (!fs.existsSync(FILE)) throw new Error(`No existe el archivo ${FILE}`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(FILE);
    const ws = wb.worksheets[0];
    return [...parseWorkbook(ws, onlyProducts).values()];
};

// -------------------------------------------------------------------
// Proceso principal (carga directa a MongoDB, sin pasar por la API)
// -------------------------------------------------------------------
const run = async () => {
    const onlyProducts = process.argv.slice(2).map((s) => s.trim()).filter(Boolean);
    const dateCreate = fmtDate();

    if (!fs.existsSync(FILE)) {
        console.log('No existe el archivo', FILE);
        return;
    }

    console.log('Conectando a MongoDB...');
    await mongoose.connect(env.MONGO_URL);
    console.log('Conectado a', env.MONGO_URL);

    console.log('Leyendo', path.basename(FILE), '...');
    const docs = await parseTiemposFile(onlyProducts);
    console.log(`Productos detectados: ${docs.length} | tareas totales: ${docs.reduce((s, d) => s + d.taskCount, 0)}`);

    if (docs.length === 0) {
        console.log('No se encontraron productos para importar.');
        await mongoose.disconnect();
        return;
    }

    // Upsert por productCode.
    const ops = docs.map((d) => ({
        updateOne: {
            filter: { productCode: d.productCode },
            update: { $set: { ...d, status: 'active', dateUpdate: dateCreate }, $setOnInsert: { dateCreate } },
            upsert: true,
        },
    }));
    const result = await pieceTime.bulkWrite(ops, { ordered: false });

    // Resumen por bodega.
    const byWarehouse = {};
    for (const d of docs) byWarehouse[d.warehouseCode] = (byWarehouse[d.warehouseCode] || 0) + 1;

    console.log('\n-------------------------------------------------');
    console.log(`Productos procesados: ${docs.length} | nuevos: ${result.upsertedCount} | actualizados: ${result.modifiedCount}`);
    console.log('Por bodega (warehouseCode):', JSON.stringify(byWarehouse));

    await mongoose.disconnect();
    console.log('Desconectado. Proceso terminado.');
};

// Solo auto-ejecuta la carga directa cuando se invoca como script (no al require()).
if (require.main === module) {
    run().catch(async (err) => {
        console.error('Fallo critico del importador de tiempos:', err);
        try { await mongoose.disconnect(); } catch (_) { /* noop */ }
        process.exit(1);
    });
}

module.exports = { parseTiemposFile, parseWorkbook, FILE };
