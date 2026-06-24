// src/global/cargaTiemposApi.js
// -------------------------------------------------------------------
// Carga los tiempos de piezas A TRAVES de la API (POST /process/piece-times),
// no directo a Mongo. Parsea el Excel con parseTiemposFile() y envia los
// documentos por lotes al endpoint. Util para validar el stack completo
// (ruta -> controller -> DAO).
//
// Requiere el servidor corriendo (npm run dev).
//
// Uso:   NODE_ENV=dev node src/global/cargaTiemposApi.js
//        NODE_ENV=dev API_URL=http://localhost:3016/api/v1 BATCH=500 node src/global/cargaTiemposApi.js
//        NODE_ENV=dev node src/global/cargaTiemposApi.js 0000-610103 0000-603721
// -------------------------------------------------------------------
const env = require('../utils/config');
const { parseTiemposFile } = require('./importadorTiempos');

const API_URL = process.env.API_URL || `http://localhost:${env.PORT}${env.ROOT_API}`;
const ENDPOINT = `${API_URL}/process/piece-times`;
const BATCH = Number(process.env.BATCH) > 0 ? Number(process.env.BATCH) : 500;

const run = async () => {
    if (typeof fetch !== 'function') {
        console.error('Este script requiere Node 18+ (fetch global). Node actual:', process.version);
        process.exit(1);
    }

    const onlyProducts = process.argv.slice(2).map((s) => s.trim()).filter(Boolean);

    console.log('Leyendo y parseando el Excel de tiempos...');
    const docs = await parseTiemposFile(onlyProducts);
    console.log(`Productos a cargar: ${docs.length} | endpoint: ${ENDPOINT} | lote: ${BATCH}`);

    if (docs.length === 0) {
        console.log('Nada que cargar.');
        return;
    }

    const totals = { upserted: 0, modified: 0, received: 0, batches: 0, failed: 0 };

    for (let i = 0; i < docs.length; i += BATCH) {
        const chunk = docs.slice(i, i + BATCH);
        totals.batches++;
        try {
            const resp = await fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(chunk),
            });
            const json = await resp.json().catch(() => ({}));
            if (!resp.ok || !json.ok) {
                totals.failed += chunk.length;
                console.log(`  [ERR] lote ${totals.batches} (${chunk.length}): HTTP ${resp.status} -> ${json.msg || 'sin detalle'}`);
                continue;
            }
            const d = json.data || {};
            totals.upserted += d.upserted || 0;
            totals.modified += d.modified || 0;
            totals.received += d.received || chunk.length;
            console.log(`  [OK]  lote ${totals.batches} (${chunk.length}): +${d.upserted || 0} nuevos / ${d.modified || 0} actualizados`);
        } catch (err) {
            totals.failed += chunk.length;
            console.log(`  [ERR] lote ${totals.batches} (${chunk.length}): ${err.message}`);
        }
    }

    console.log('\n-------------------------------------------------');
    console.log(`Lotes: ${totals.batches} | recibidos: ${totals.received} | nuevos: ${totals.upserted} | actualizados: ${totals.modified} | fallidos: ${totals.failed}`);
    console.log('Proceso terminado.');
};

run().catch((err) => {
    console.error('Fallo critico del cargador via API:', err);
    process.exit(1);
});
