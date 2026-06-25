// src/global/importadorEstructuras.js
// -------------------------------------------------------------------
// Importa las estructuras (BOM) de los archivos "Portafolio 2026_archivo N.xlsx"
// a la coleccion productStructures. Cruza cada hoja (= referencia) con Base.xlsx
// para resolver EAN / referencia comercial / archivo de origen.
//
// Uso:   NODE_ENV=dev node src/global/importadorEstructuras.js
//        NODE_ENV=dev node src/global/importadorEstructuras.js 01164 02104   (solo esas refs)
// -------------------------------------------------------------------
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const env = require('../utils/config');
const productStructure = require('../process/model/productStructure');

const ARC_DIR = path.resolve(__dirname, '../assets/arc');
const BASE_FILE = path.join(ARC_DIR, 'Base.xlsx');

// Indices de columna (1-based, como expone ExcelJS en row.getCell)
const COL = {
    I: 1, PRODUCTO: 2, NOMBRE: 3, CANT_BASE: 4, CANT_REQ: 5,
    TIEMPO_MO: 6, ULT_PRECIO: 7, UN: 8, BO: 9, NOMBRE_BODEGA: 10, NO_PIEZAS: 11,
};

// -------------------------------------------------------------------
// Helpers de lectura de celdas (ExcelJS devuelve objetos para formulas/richText)
// -------------------------------------------------------------------
const cellText = (cell) => {
    const v = cell ? cell.value : null;
    if (v === null || v === undefined) return '';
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

// itemType desde la columna I (P/p -> product, R/r/M/m -> rawMaterial)
const resolveItemType = (rawI) => {
    const c = (rawI || '').trim().charAt(0).toUpperCase();
    if (c === 'P') return 'product';
    if (c === 'R' || c === 'M') return 'rawMaterial';
    return null; // no es una linea de BOM (encabezado/resumen)
};

// -------------------------------------------------------------------
// 1. Maestro Base.xlsx -> mapa internalCode => { ean, reference, sourceFile }
// -------------------------------------------------------------------
const loadBaseMaster = async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(BASE_FILE);
    const ws = wb.getWorksheet('Hoja1') || wb.worksheets[0];

    const map = {};
    ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return; // encabezado
        const ean = cellText(row.getCell(1)).trim();          // EAN
        const internalCode = cellText(row.getCell(4)).trim(); // Codigo (01164)
        const reference = cellText(row.getCell(5)).trim();    // Referencia comercial
        const sourceFile = cellNum(row.getCell(6));           // Archivo (1..7)
        if (internalCode) {
            map[internalCode] = { ean, reference, sourceFile };
        }
    });
    return map;
};

// -------------------------------------------------------------------
// 2. Parseo de una hoja (referencia) -> { productName, baseQuantity, bom[] }
//    Construye el grafo de ruta con la logica de pila por niveles (nodo = BO).
// -------------------------------------------------------------------
const parseSheet = (ws) => {
    const bom = [];
    const stack = [];            // pila de jerarquia: cada item es una linea ya creada
    let position = 0;
    let productName = '';

    ws.eachRow((row) => {
        const rawNombre = cellText(row.getCell(COL.NOMBRE));
        // El codigo de bodega (BO) viene con casing inconsistente en el Excel (AE/ae, WT/wt).
        // Se normaliza a MAYUSCULAS para que el nodo sea unico en el grafo de ruta.
        const bo = cellText(row.getCell(COL.BO)).trim().toUpperCase();
        const itemType = resolveItemType(cellText(row.getCell(COL.I)));

        // Linea valida de BOM: tiene prefijo numerico de nivel, tipo P/R y un BO
        // que sea codigo de bodega real (al menos una letra; descarta ruido como "9").
        const matchNivel = rawNombre.match(/^\s*(\d+)\s/);
        if (!matchNivel || !bo || !/[A-Z]/.test(bo) || !itemType) return;

        const level = parseInt(matchNivel[1], 10);
        const line = {
            position: position++,
            level,
            itemType,
            rawType: cellText(row.getCell(COL.I)).trim(),
            productCode: cellText(row.getCell(COL.PRODUCTO)).trim(),
            name: rawNombre.replace(/^\s*\d+\s*/, '').trim(),
            baseQuantity: cellNum(row.getCell(COL.CANT_BASE)),
            requiredQuantity: cellNum(row.getCell(COL.CANT_REQ)),
            standardTime: cellNum(row.getCell(COL.TIEMPO_MO)),
            lastPurchasePrice: cellNum(row.getCell(COL.ULT_PRECIO)),
            unit: cellText(row.getCell(COL.UN)).trim(),
            warehouseCode: bo,
            warehouseName: cellText(row.getCell(COL.NOMBRE_BODEGA)).trim(),
            piecesCount: cellNum(row.getCell(COL.NO_PIEZAS)),
            nextNode: null,
            parallelDependencies: [],
        };

        // Nombre del producto raiz = primera linea de nivel mas bajo.
        if (!productName) productName = line.name;

        // --- Logica de pila: desapilar hasta encontrar al padre (nivel menor) ---
        while (stack.length > 0 && stack[stack.length - 1].level >= level) {
            stack.pop();
        }
        if (stack.length > 0) {
            const parent = stack[stack.length - 1];
            line.nextNode = parent.warehouseCode;                 // a quien entrega esta linea
            if (!parent.parallelDependencies.includes(bo)) {
                parent.parallelDependencies.push(bo);             // quienes alimentan al padre
            }
        }
        stack.push(line);
        bom.push(line);
    });

    // baseQuantity de la cabecera "ESTRUCTURA PRODUCTO: ... Cantidad 1.0000"
    let baseQuantity = 1;
    const header = cellText(ws.getCell('A4')) + ' ' + cellText(ws.getCell('A3'));
    const mCant = header.match(/Cantidad\s+([\d.,]+)/i);
    if (mCant) baseQuantity = parseFloat(mCant[1].replace(',', '.')) || 1;

    return { productName, baseQuantity, bom };
};

// -------------------------------------------------------------------
// 3. Proceso principal
// -------------------------------------------------------------------
const run = async () => {
    const onlyRefs = process.argv.slice(2).map((s) => s.trim()).filter(Boolean);
    const dateCreate = fmtDate();

    console.log('Conectando a MongoDB...');
    await mongoose.connect(env.MONGO_URL);
    console.log('Conectado a', env.MONGO_URL);

    const baseMaster = await loadBaseMaster();
    console.log(`Base.xlsx: ${Object.keys(baseMaster).length} referencias en el maestro.`);

    const portafolios = fs.readdirSync(ARC_DIR)
        .filter((f) => /^Portafolio 2026_archivo \d+\.xlsx$/i.test(f))
        .sort();

    const summary = { processed: 0, upserted: 0, skipped: 0, errors: [] };

    for (const file of portafolios) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(path.join(ARC_DIR, file));
        console.log(`\n=== ${file} (${wb.worksheets.length} hojas) ===`);

        for (const ws of wb.worksheets) {
            const internalCode = ws.name.trim();
            if (onlyRefs.length && !onlyRefs.includes(internalCode)) continue;

            try {
                const { productName, baseQuantity, bom } = parseSheet(ws);
                if (bom.length === 0) {
                    console.log(`  [SKIP] ${internalCode}: sin lineas de BOM.`);
                    summary.skipped++;
                    continue;
                }

                const master = baseMaster[internalCode] || {};
                const doc = {
                    internalCode,
                    ean: master.ean || '',
                    reference: master.reference || '',
                    productName,
                    sourceFile: master.sourceFile || null,
                    baseQuantity,
                    bom,
                    status: 'active',
                    dateCreate,
                };

                await productStructure.updateOne(
                    { internalCode },
                    { $set: doc },
                    { upsert: true },
                );

                console.log(`  [OK]   ${internalCode}: ${bom.length} lineas BOM (EAN ${doc.ean || 's/EAN'}).`);
                summary.processed++;
                summary.upserted++;
            } catch (err) {
                console.log(`  [ERR]  ${internalCode}: ${err.message}`);
                summary.errors.push({ ref: internalCode, error: err.message });
            }
        }
    }

    console.log('\n-------------------------------------------------');
    console.log(`Referencias importadas: ${summary.upserted}`);
    console.log(`Omitidas (sin BOM):     ${summary.skipped}`);
    console.log(`Errores:                ${summary.errors.length}`);
    if (summary.errors.length) console.log(summary.errors);

    await mongoose.disconnect();
    console.log('Desconectado. Proceso terminado.');
};

// Solo auto-ejecuta la carga cuando se invoca como script (no al require()).
if (require.main === module) {
    run().catch(async (err) => {
        console.error('Fallo critico del importador:', err);
        try { await mongoose.disconnect(); } catch (_) { /* noop */ }
        process.exit(1);
    });
}

module.exports = { parseSheet, cellText, cellNum, fmtDate };
