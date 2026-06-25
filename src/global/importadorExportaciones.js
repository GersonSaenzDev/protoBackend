// src/global/importadorExportaciones.js
// -------------------------------------------------------------------
// Importa los portafolios de EXPORTACION a la coleccion productStructures.
// A diferencia de importadorEstructuras (que cruza con Base.xlsx), estos archivos NO
// tienen maestro: el EAN se CONSTRUYE y el mapeo de campos es distinto (ajuste pedido):
//
//   EAN-13       = '7706060' + codigo(5 digitos) + digito verificador (calculado)
//   internalCode = codigo(5 digitos) + digito verificador  (6 digitos)   [decision del usuario]
//   reference    = nombre comercial de la hoja 'Consolidado' (col B, junto al codigo)
//   productName  = nombre raiz del BOM (primera linea de la estructura)
//
// Cada archivo trae una hoja 'Consolidado' (indice CODIGO/REFERENCIA) y una hoja por
// referencia (nombrada con el codigo de 5 digitos) con el BOM estandar.
//
// Uso:  NODE_ENV=dev node src/global/importadorExportaciones.js
// -------------------------------------------------------------------
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const env = require('../utils/config');
const productStructure = require('../process/model/productStructure');
const { parseSheet, cellText, fmtDate } = require('./importadorEstructuras');

const ASSETS_DIR = path.resolve(__dirname, '../assets');
const FILES = [
    'Portafolio 2026_Exportación 2.xlsx',
    'Portafolio 2026_Exportación 3.xlsx',
];

// Digito verificador EAN-13 a partir de los primeros 12 digitos.
const ean13CheckDigit = (d12) => {
    let sum = 0;
    for (let i = 0; i < 12; i++) {
        const n = Number(d12[i]) || 0;
        sum += (i % 2 === 0) ? n : n * 3;
    }
    return (10 - (sum % 10)) % 10;
};

// Construye { ean, internalCode } desde un codigo de 5 digitos.
const buildEan = (rawCode) => {
    const code = String(rawCode || '').trim();
    const code5 = code.replace(/\D/g, '').padStart(5, '0').slice(-5);
    const d12 = `7706060${code5}`;                 // 7 + 5 = 12 digitos
    const check = ean13CheckDigit(d12);
    return { ean: `${d12}${check}`, internalCode: `${code5}${check}` }; // internalCode = 6 digitos
};

// Lee la hoja Consolidado -> mapa codigo(5 digitos) => referencia comercial.
const loadConsolidado = (wb) => {
    const ws = wb.getWorksheet('Consolidado') || wb.worksheets[0];
    const map = {};
    ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return; // encabezado CODIGO | REFERENCIA
        const code = cellText(row.getCell(1)).trim();
        const reference = cellText(row.getCell(2)).trim();
        if (/^\d+$/.test(code)) map[code] = reference;
    });
    return map;
};

const run = async () => {
    const dateCreate = fmtDate();
    console.log('Conectando a MongoDB...');
    await mongoose.connect(env.MONGO_URL);
    console.log('Conectado a', env.MONGO_URL);

    const summary = { processed: 0, skipped: 0, errors: [] };

    for (const file of FILES) {
        const full = path.join(ASSETS_DIR, file);
        if (!fs.existsSync(full)) { console.log(`[SKIP archivo] no existe: ${file}`); continue; }

        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(full);
        const consolidado = loadConsolidado(wb);
        console.log(`\n=== ${file} (${wb.worksheets.length} hojas, ${Object.keys(consolidado).length} en Consolidado) ===`);

        for (const ws of wb.worksheets) {
            const code = ws.name.trim();
            if (!/^\d{4,6}$/.test(code)) continue; // saltar 'Consolidado' y hojas no-referencia

            try {
                const { productName, baseQuantity, bom } = parseSheet(ws);
                if (bom.length === 0) {
                    console.log(`  [SKIP] ${code}: sin lineas de BOM.`);
                    summary.skipped++;
                    continue;
                }

                const { ean, internalCode } = buildEan(code);
                const reference = consolidado[code] || '';

                const doc = {
                    internalCode,
                    ean,
                    reference,
                    productName,
                    sourceFile: null,
                    baseQuantity,
                    bom,
                    status: 'active',
                    dateCreate,
                };

                await productStructure.updateOne({ internalCode }, { $set: doc }, { upsert: true });
                console.log(`  [OK]   ${code} -> internalCode ${internalCode} | EAN ${ean} | ${reference} | ${bom.length} lineas`);
                summary.processed++;
            } catch (err) {
                console.log(`  [ERR]  ${code}: ${err.message}`);
                summary.errors.push({ code, error: err.message });
            }
        }
    }

    console.log('\n-------------------------------------------------');
    console.log(`Referencias importadas: ${summary.processed}`);
    console.log(`Omitidas (sin BOM):     ${summary.skipped}`);
    console.log(`Errores:                ${summary.errors.length}`);
    if (summary.errors.length) console.log(summary.errors);

    await mongoose.disconnect();
    console.log('Desconectado. Proceso terminado.');
};

run().catch(async (err) => {
    console.error('Fallo critico del importador de exportaciones:', err);
    try { await mongoose.disconnect(); } catch (_) { /* noop */ }
    process.exit(1);
});
